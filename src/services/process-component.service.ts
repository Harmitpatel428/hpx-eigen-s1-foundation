import {
  PrismaClient, DocCaseStatus, DocEventType, ProcessHandoffState, NotificationType,
  ComponentProcessStatus, Prisma,
} from '@prisma/client';
import { AuditService } from './audit.service';
import { NotificationService } from './notification.service';
import { ValidationError, ResourceNotFoundError, BusinessRuleViolationError, ConflictError } from '../types/exceptions';
import { componentAssigneeWhere } from '../utils/process-eligibility.helper';
import { nextComponentStatus, ComponentAction } from '../domain/component-status';
import type { TenantContext } from './documentation.service';

export type ComponentWriteResult = {
  selectionId: string;
  assignedTo: string | null;
  processStatus: ComponentProcessStatus;
};

/** Per-component Process assignment (Process dept). Writes are only allowed in the Window. */
export class ProcessComponentService {
  private readonly audit: AuditService;
  private readonly notifications: NotificationService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
    this.notifications = new NotificationService(prisma);
  }

  /** Assign or reassign a component selection to an E-component user. */
  async assign(ctx: TenantContext, selectionId: string, assigneeUserId: string): Promise<ComponentWriteResult> {
    const out = await this.prisma.$transaction(async (tx) => {
      const sel = await this.findSelection(tx, ctx, selectionId);
      const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);

      const eligible = await tx.user.findFirst({
        where: { id: assigneeUserId, ...componentAssigneeWhere(ctx.tenantId) },
        select: { id: true },
      });
      if (!eligible) throw new ValidationError('Assignee is not eligible for Process components.');

      const previous = sel.assignedTo;
      if (previous === assigneeUserId) {
        return { result: { selectionId, assignedTo: previous, processStatus: sel.processStatus }, notify: null };
      }

      const upd = await tx.docCasePolicyComponent.updateMany({
        where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null, assignedTo: previous },
        data: { assignedTo: assigneeUserId, assignedAt: new Date(), assignedBy: ctx.userId },
      });
      if (upd.count === 0) throw new ConflictError();

      await tx.docCaseEvent.create({
        data: {
          tenantId: ctx.tenantId, caseId: docCase.id, eventType: DocEventType.PROCESS_COMPONENT_ASSIGNED,
          actorUserId: ctx.userId,
          payload: { selectionId, assignedTo: assigneeUserId, previous } as Prisma.InputJsonValue,
        },
      });
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_COMPONENT_ASSIGNED', entityType: 'DocCasePolicyComponent', entityId: selectionId,
        operation: 'UPDATE',
        payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, assignedTo: assigneeUserId, previous },
      });

      return {
        result: { selectionId, assignedTo: assigneeUserId, processStatus: sel.processStatus },
        notify: {
          title: previous ? 'Component reassigned to you' : 'Component assigned to you',
          message: [sel.component.name, sel.policyAssignment.caseType.name, docCase.caseNumber].filter(Boolean).join(' · '),
        },
      };
    });

    // Post-commit, best-effort: notify the new assignee (not the actor).
    if (out.notify && assigneeUserId !== ctx.userId) {
      try {
        await this.notifications.createMany([{
          tenantId: ctx.tenantId,
          recipientUserId: assigneeUserId,
          type: NotificationType.PROCESS_COMPONENT_ASSIGNED,
          title: out.notify.title,
          message: out.notify.message,
          actionUrl: `/process?component=${selectionId}`,
        }]);
      } catch { /* notifications are best-effort */ }
    }
    return out.result;
  }

  /** Tenant-scoped, non-deleted selection (+ names for notifications); 404 otherwise. */
  private async findSelection(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string) {
    const sel = await tx.docCasePolicyComponent.findFirst({
      where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null, policyAssignment: { deletedAt: null } },
      include: {
        component: { select: { name: true } },
        policyAssignment: { select: { caseType: { select: { name: true } } } },
      },
    });
    if (!sel) throw new ResourceNotFoundError();
    return sel;
  }

  /**
   * Lock the case row, then require the Window (TRANSFERRED_TO_PROCESS + ACCEPTED).
   * The lock serializes against the case COMPLETE write so a Frozen case can't be mutated.
   */
  private async lockCaseInWindow(tx: Prisma.TransactionClient, ctx: TenantContext, caseId: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "DocCase" WHERE id = ${caseId}::uuid AND "tenantId" = ${ctx.tenantId}::uuid AND "deletedAt" IS NULL FOR UPDATE`;
    if (locked.length === 0) throw new ResourceNotFoundError();
    const docCase = await tx.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null },
      select: { id: true, caseNumber: true, status: true, processHandoffState: true },
    });
    if (!docCase) throw new ResourceNotFoundError();
    if (docCase.status !== DocCaseStatus.TRANSFERRED_TO_PROCESS || docCase.processHandoffState !== ProcessHandoffState.ACCEPTED) {
      throw new BusinessRuleViolationError('Components can only be changed while the case is being processed.');
    }
    return docCase;
  }

  /** Start / complete / reopen a component. Assignee (E-component) or view-all only; Window only. */
  async transition(ctx: TenantContext, selectionId: string, action: ComponentAction, canViewAll: boolean): Promise<ComponentWriteResult> {
    return this.prisma.$transaction(async (tx) => {
      const sel = await this.findSelection(tx, ctx, selectionId);
      if (!canViewAll) {
        const mine = sel.assignedTo === ctx.userId
          && !!(await tx.user.findFirst({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) }, select: { id: true } }));
        if (!mine) throw new ResourceNotFoundError();
      }
      const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);

      // Re-read under the lock so we never act on a stale status.
      const cur = await tx.docCasePolicyComponent.findFirst({
        where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null },
        select: { processStatus: true, assignedTo: true },
      });
      if (!cur) throw new ResourceNotFoundError();
      // Re-check ownership under the lock: a concurrent reassign may have moved it.
      if (!canViewAll && cur.assignedTo !== ctx.userId) throw new ResourceNotFoundError();
      const from = cur.processStatus;
      const to = nextComponentStatus(action, from);
      if (!to) throw new BusinessRuleViolationError(`Cannot ${action} a component that is ${from}.`);

      const upd = await tx.docCasePolicyComponent.updateMany({
        where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null, processStatus: from },
        data: { processStatus: to, statusChangedAt: new Date() },
      });
      if (upd.count === 0) throw new ConflictError();

      await tx.docCaseEvent.create({
        data: {
          tenantId: ctx.tenantId, caseId: docCase.id, eventType: DocEventType.PROCESS_COMPONENT_STATUS_CHANGED,
          actorUserId: ctx.userId,
          payload: { selectionId, from, to, action } as Prisma.InputJsonValue,
        },
      });
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_COMPONENT_STATUS_CHANGED', entityType: 'DocCasePolicyComponent', entityId: selectionId,
        operation: 'UPDATE',
        payload: { caseId: docCase.id, selectionId, from, to },
      });
      return { selectionId, assignedTo: cur.assignedTo, processStatus: to };
    });
  }
}
