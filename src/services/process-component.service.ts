import {
  PrismaClient, DocCaseStatus, DocEventType, ProcessHandoffState, NotificationType,
  ComponentProcessStatus, Prisma,
} from '@prisma/client';
import { AuditService } from './audit.service';
import { NotificationService } from './notification.service';
import { ValidationError, ResourceNotFoundError, BusinessRuleViolationError, ConflictError } from '../types/exceptions';
import { componentAssigneeWhere } from '../utils/process-eligibility.helper';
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
      const sel = await tx.docCasePolicyComponent.findFirst({
        where: {
          id: selectionId, tenantId: ctx.tenantId, deletedAt: null,
          policyAssignment: { deletedAt: null },
          // case is a bare uuid on the selection (no relation) — checked below.
        },
        include: {
          component: { select: { name: true } },
          policyAssignment: { select: { caseType: { select: { name: true } } } },
        },
      });
      if (!sel) throw new ResourceNotFoundError();
      const docCase = await tx.docCase.findFirst({
        where: { id: sel.caseId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true, caseNumber: true, status: true, processHandoffState: true },
      });
      if (!docCase) throw new ResourceNotFoundError();

      if (docCase.status !== DocCaseStatus.TRANSFERRED_TO_PROCESS || docCase.processHandoffState !== ProcessHandoffState.ACCEPTED) {
        throw new BusinessRuleViolationError('Components can only be assigned while the case is being processed.');
      }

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
        where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null },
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
          message: `${sel.component.name} · ${sel.policyAssignment.caseType.name} · ${docCase.caseNumber ?? ''}`,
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
}
