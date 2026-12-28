import {
  PrismaClient, DocCaseStatus, DocEventType, ProcessHandoffState, NotificationType,
  ComponentProcessStatus, Prisma, ProcessRequirementStatus, DocDocumentStatus,
} from '@prisma/client';
import { AuditService } from './audit.service';
import { NotificationService } from './notification.service';
import { ValidationError, ResourceNotFoundError, BusinessRuleViolationError, ConflictError, BulkAssignRejectedError } from '../types/exceptions';
import { componentAssigneeWhere } from '../utils/process-eligibility.helper';
import { nextComponentStatus, ComponentAction } from '../domain/component-status';
import { caseAssignBlock, planBulkAssign } from '../domain/bulk-assign';
import type { TenantContext } from './documentation.service';
import { changeDates, datesForAssign, deadlineHistory, saveAssignment, type DeadlineView } from './component-deadline.service';
import { ComponentAssignee, loadComponentAssignees, assigneeDisplayName } from '../utils/policy-assignment-shape';
import { handedToProcessWhere } from '../utils/process-case-visibility.helper';

export type ComponentWriteResult = {
  selectionId: string;
  assignedTo: string | null;
  processStatus: ComponentProcessStatus;
};

export type BulkAssignResult = { caseId: string; assignedTo: string; changed: number; unchanged: number };

export type MyComponentRow = {
  selectionId: string;
  componentName: string;
  isMandatory: boolean;
  policyName: string;
  processStatus: ComponentProcessStatus;
  case: { id: string; caseNumber: string | null; company: string | null; frozen: boolean };
  requirementStatuses: (ProcessRequirementStatus | null)[];
};

export type ComponentDetail = {
  selectionId: string;
  componentName: string;
  isMandatory: boolean;
  policyName: string;
  processStatus: ComponentProcessStatus;
  assignedAt: Date | null;
  assignee: ComponentAssignee | null;
  case: { id: string; caseNumber: string | null; company: string | null; windowOpen: boolean; frozen: boolean };
  requirements: {
    id: string;
    name: string;
    isMandatory: boolean;
    status: DocDocumentStatus;
    processRequirementStatus: ProcessRequirementStatus | null;
    sharedWith: { componentName: string; assigneeName: string | null }[];
    file: { id: string; uploadedAt: Date } | null;
  }[];
};

const CASE_SELECT = {
  id: true, caseNumber: true, status: true, processHandoffState: true, lead: { select: { company: true } },
} satisfies Prisma.DocCaseSelect;

/** Linked (via DocCaseDocumentComponentSource) non-deleted requirements, in requirement order. */
const linkedSources = <S extends Prisma.DocCaseDocumentSelect>(select: S) => ({
  where: { deletedAt: null, document: { deletedAt: null } },
  orderBy: [{ document: { displayOrder: 'asc' } }, { document: { createdAt: 'asc' } }],
  select: { document: { select } },
}) satisfies Prisma.DocCasePolicyComponent$documentSourcesArgs;

/** Each requirement once, even if a selection is linked to it twice. */
function uniqueDocs<D extends { id: string }>(sources: { document: D }[]): D[] {
  const byId = new Map(sources.map(s => [s.document.id, s.document]));
  return [...byId.values()];
}

/** Per-component Process assignment (Process dept). Writes are only allowed in the Window. */
export class ProcessComponentService {
  private readonly audit: AuditService;
  private readonly notifications: NotificationService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
    this.notifications = new NotificationService(prisma);
  }

  /**
   * Assign or reassign a component selection to an E-component user. Where the firm has deadlines on, a
   * component without dates gets them here (`dates`, as sent), also when its person stays the same.
   */
  async assign(ctx: TenantContext, selectionId: string, assigneeUserId: string, dates?: unknown): Promise<ComponentWriteResult> {
    const out = await this.prisma.$transaction(async (tx) => {
      const sel = await this.findSelection(tx, ctx, selectionId);
      const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);

      await this.requireComponentAssignee(tx, ctx, assigneeUserId);

      const deadline = await datesForAssign(tx, ctx, [selectionId], new Map(dates == null ? [] : [[selectionId, dates]]));

      const previous = sel.assignedTo;
      if (previous === assigneeUserId) {
        if (deadline.on) await saveAssignment(tx, this.audit, ctx, assigneeUserId, deadline.fresh, [], docCase);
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
      if (deadline.on) await saveAssignment(tx, this.audit, ctx, assigneeUserId, deadline.fresh, [{ id: selectionId, assignedTo: previous }], docCase);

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

  /**
   * Assign many components of one case to one user, all or nothing. Status and requirement
   * annotations are kept; components already theirs are left alone (no event, no audit).
   * Concurrent writers queue on the case lock, so the last one wins with a correct `previous`;
   * the single assign keeps its own optimistic guard.
   */
  async bulkAssign(ctx: TenantContext, caseId: string, selectionIds: string[], assigneeUserId: string, dates: Map<string, unknown> = new Map()): Promise<BulkAssignResult> {
    const out = await this.prisma.$transaction(async (tx) => {
      const docCase = await this.lockCase(tx, ctx, caseId);
      const ids = Prisma.join(selectionIds.map(id => Prisma.sql`${id}::uuid`));
      const rows = await tx.$queryRaw<Array<{ id: string; assignedTo: string | null }>>`
        SELECT pc.id, pc."assignedTo" FROM "DocCasePolicyComponent" pc
        JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."deletedAt" IS NULL
        WHERE pc.id IN (${ids}) AND pc."caseId" = ${caseId}::uuid AND pc."tenantId" = ${ctx.tenantId}::uuid AND pc."deletedAt" IS NULL
        ORDER BY pc.id FOR UPDATE OF pc`;

      const plan = planBulkAssign(selectionIds, rows, caseAssignBlock(docCase.status, docCase.processHandoffState), assigneeUserId);
      if (plan.rejected.length) throw new BulkAssignRejectedError(plan.rejected);
      await this.requireComponentAssignee(tx, ctx, assigneeUserId);
      const deadline = await datesForAssign(tx, ctx, selectionIds, dates, true);

      const changed = plan.changed.length;
      if (changed > 0) {
        await tx.docCasePolicyComponent.updateMany({
          where: { id: { in: plan.changed.map(r => r.id) }, tenantId: ctx.tenantId },
          data: { assignedTo: assigneeUserId, assignedAt: new Date(), assignedBy: ctx.userId },
        });
        await tx.docCaseEvent.createMany({
          data: plan.changed.map(r => ({
            tenantId: ctx.tenantId, caseId, eventType: DocEventType.PROCESS_COMPONENT_ASSIGNED, actorUserId: ctx.userId,
            payload: { selectionId: r.id, assignedTo: assigneeUserId, previous: r.assignedTo } as Prisma.InputJsonValue,
          })),
        });
        await this.audit.appendInTx(tx, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId,
          eventType: 'PROCESS_COMPONENTS_BULK_ASSIGNED', entityType: 'DocCase', entityId: caseId,
          operation: 'UPDATE',
          payload: {
            caseNumber: docCase.caseNumber, assignedTo: assigneeUserId,
            components: plan.changed.map(r => ({ selectionId: r.id, previous: r.assignedTo })),
          },
        });
      }
      if (deadline.on) await saveAssignment(tx, this.audit, ctx, assigneeUserId, deadline.fresh, plan.changed, docCase);
      return { caseNumber: docCase.caseNumber, changed, unchanged: plan.unchanged.length };
    });

    // Post-commit, best-effort: one summary for the whole operation (never for the actor).
    if (out.changed > 0 && assigneeUserId !== ctx.userId) {
      try {
        await this.notifications.createMany([{
          tenantId: ctx.tenantId,
          recipientUserId: assigneeUserId,
          type: NotificationType.PROCESS_COMPONENT_ASSIGNED,
          title: `${out.changed} component${out.changed === 1 ? '' : 's'} assigned to you`,
          message: out.caseNumber ?? 'Open the case to see them.',
          actionUrl: `/process?caseId=${caseId}`,
        }]);
      } catch { /* notifications are best-effort */ }
    }
    return { caseId, assignedTo: assigneeUserId, changed: out.changed, unchanged: out.unchanged };
  }

  /** Same rule as the picker (GET /process/assignees?pool=component). */
  private async requireComponentAssignee(tx: Prisma.TransactionClient, ctx: TenantContext, userId: string) {
    const eligible = await tx.user.findFirst({
      where: { id: userId, ...componentAssigneeWhere(ctx.tenantId) },
      select: { id: true },
    });
    if (!eligible) throw new ValidationError('Assignee is not eligible for Process components.');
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

  /** Lock the case row, which serializes against the case COMPLETE write. 404 when absent/foreign. */
  private async lockCase(tx: Prisma.TransactionClient, ctx: TenantContext, caseId: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "DocCase" WHERE id = ${caseId}::uuid AND "tenantId" = ${ctx.tenantId}::uuid AND "deletedAt" IS NULL FOR UPDATE`;
    if (locked.length === 0) throw new ResourceNotFoundError();
    const docCase = await tx.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null },
      select: { id: true, caseNumber: true, status: true, processHandoffState: true },
    });
    if (!docCase) throw new ResourceNotFoundError();
    return docCase;
  }

  /** Lock the case row, then require the Window (TRANSFERRED_TO_PROCESS + ACCEPTED). */
  private async lockCaseInWindow(tx: Prisma.TransactionClient, ctx: TenantContext, caseId: string) {
    const docCase = await this.lockCase(tx, ctx, caseId);
    if (caseAssignBlock(docCase.status, docCase.processHandoffState)) {
      throw new BusinessRuleViolationError('Components can only be changed while the case is being processed.');
    }
    return docCase;
  }

  /** Move a component's Proposed Date, or both dates when the government moved its own. Window only. */
  async changeDates(ctx: TenantContext, selectionId: string, body: Record<string, unknown>): Promise<DeadlineView> {
    return this.prisma.$transaction(async (tx) => {
      const sel = await this.findSelection(tx, ctx, selectionId);
      const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);
      return changeDates(tx, this.audit, ctx, selectionId, body, docCase);
    });
  }

  /** What happened to a component's dates. The route lets managers in only (view-all); every miss is the same 404. */
  async history(ctx: TenantContext, selectionId: string) {
    const sel = await this.prisma.docCasePolicyComponent.findFirst({
      where: {
        id: selectionId, tenantId: ctx.tenantId, deletedAt: null,
        policyAssignment: { deletedAt: null, case: { deletedAt: null, AND: [handedToProcessWhere] } },
      },
      select: { id: true },
    });
    if (!sel) throw new ResourceNotFoundError();
    return deadlineHistory(this.prisma, ctx.tenantId, selectionId);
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

  /** The caller's assigned components on Window or Frozen cases. Empty unless the caller ∈ E-component. */
  async listMine(ctx: TenantContext): Promise<MyComponentRow[]> {
    if (!(await this.isComponentAssignee(ctx))) return [];
    // One person can have over a thousand components. Asked as one nested question, the same few hundred cases and
    // thousands of requirements took half a second to assemble; so each table is asked once, side by side.
    const mine = { tenantId: ctx.tenantId, deletedAt: null, assignedTo: ctx.userId };
    const handedOver = { tenantId: ctx.tenantId, deletedAt: null, case: { deletedAt: null, status: DocCaseStatus.TRANSFERRED_TO_PROCESS } };
    const [rows, policies, required] = await Promise.all([
      this.prisma.docCasePolicyComponent.findMany({
        where: { ...mine, policyAssignment: handedOver },
        orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
        select: { id: true, processStatus: true, policyAssignmentId: true, component: { select: { name: true, isMandatory: true } } },
      }),
      this.prisma.docCasePolicyAssignment.findMany({
        where: { ...handedOver, components: { some: mine } },
        select: { id: true, caseType: { select: { name: true } }, case: { select: CASE_SELECT } },
      }),
      this.prisma.$queryRaw<{ id: string; statuses: (ProcessRequirementStatus | null)[] }[]>`
        SELECT s.id, json_agg(d."processRequirementStatus" ORDER BY d."displayOrder", d."createdAt") AS statuses
        FROM (SELECT DISTINCT pc.id, l."documentId" FROM "DocCasePolicyComponent" pc
              JOIN "DocCaseDocumentComponentSource" l ON l."policyComponentId" = pc.id AND l."tenantId" = pc."tenantId" AND l."deletedAt" IS NULL
              WHERE pc."tenantId" = ${ctx.tenantId}::uuid AND pc."assignedTo" = ${ctx.userId}::uuid AND pc."deletedAt" IS NULL) s
        JOIN "DocCaseDocument" d ON d.id = s."documentId" AND d."deletedAt" IS NULL
        GROUP BY s.id`,
    ]);
    const policyOf = new Map(policies.map(p => [p.id, p]));
    const statusesOf = new Map(required.map(r => [r.id, r.statuses]));
    return rows.flatMap(r => {
      const policy = policyOf.get(r.policyAssignmentId);
      if (!policy) return []; // the case moved on between the questions
      const c = policy.case;
      return [{
        selectionId: r.id,
        componentName: r.component.name,
        isMandatory: r.component.isMandatory,
        policyName: policy.caseType.name,
        processStatus: r.processStatus,
        case: { id: c.id, caseNumber: c.caseNumber, company: c.lead.company, frozen: c.processHandoffState === ProcessHandoffState.COMPLETED },
        requirementStatuses: statusesOf.get(r.id) ?? [],
      }];
    });
  }

  /**
   * One component with its linked requirements. View-all sees any selection on a case handed to Process; anyone else
   * only their own, while ∈ E-component, on a Window/Frozen case. Every miss is the same 404.
   */
  async getComponent(ctx: TenantContext, selectionId: string, canViewAll: boolean): Promise<ComponentDetail> {
    const sel = await this.prisma.docCasePolicyComponent.findFirst({
      where: {
        id: selectionId, tenantId: ctx.tenantId, deletedAt: null,
        ...(canViewAll ? {} : { assignedTo: ctx.userId }),
        policyAssignment: {
          deletedAt: null,
          case: { deletedAt: null, ...(canViewAll ? { AND: [handedToProcessWhere] } : { status: DocCaseStatus.TRANSFERRED_TO_PROCESS }) },
        },
      },
      select: {
        id: true, processStatus: true, assignedTo: true, assignedAt: true,
        component: { select: { name: true, isMandatory: true } },
        policyAssignment: { select: { caseType: { select: { name: true } }, case: { select: CASE_SELECT } } },
        documentSources: linkedSources({
          id: true, name: true, isMandatory: true, status: true, processRequirementStatus: true,
          uploadedFiles: { where: { deletedAt: null, isActive: true }, orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, createdAt: true } },
          componentSources: {
            where: {
              deletedAt: null, policyComponentId: { not: selectionId },
              policyComponent: { deletedAt: null, policyAssignment: { deletedAt: null } },
            },
            orderBy: [{ displayOrderAtLink: 'asc' }, { createdAt: 'asc' }],
            select: { policyComponentId: true, policyComponent: { select: { assignedTo: true, component: { select: { name: true } } } } },
          },
        }),
      },
    });
    if (!sel) throw new ResourceNotFoundError();
    if (!canViewAll && !(await this.isComponentAssignee(ctx))) throw new ResourceNotFoundError();

    const docs = uniqueDocs(sel.documentSources);
    const userIds = [sel.assignedTo, ...docs.flatMap(d => d.componentSources.map(s => s.policyComponent.assignedTo))]
      .filter((x): x is string => !!x);
    const assignees = await loadComponentAssignees(this.prisma, ctx.tenantId, userIds);
    const nameOf = (id: string | null) => {
      const a = id ? assignees.get(id) : undefined;
      return a ? assigneeDisplayName(a) : null;
    };
    const c = sel.policyAssignment.case;
    return {
      selectionId: sel.id,
      componentName: sel.component.name,
      isMandatory: sel.component.isMandatory,
      policyName: sel.policyAssignment.caseType.name,
      processStatus: sel.processStatus,
      assignedAt: sel.assignedAt,
      assignee: (sel.assignedTo && assignees.get(sel.assignedTo)) || null,
      case: {
        id: c.id, caseNumber: c.caseNumber, company: c.lead.company,
        windowOpen: c.status === DocCaseStatus.TRANSFERRED_TO_PROCESS && c.processHandoffState === ProcessHandoffState.ACCEPTED,
        frozen: c.processHandoffState === ProcessHandoffState.COMPLETED,
      },
      requirements: docs.map(d => ({
        id: d.id, name: d.name, isMandatory: d.isMandatory, status: d.status,
        processRequirementStatus: d.processRequirementStatus,
        sharedWith: [...new Map(d.componentSources.map(s => [s.policyComponentId, s.policyComponent])).values()]
          .map(pc => ({ componentName: pc.component.name, assigneeName: nameOf(pc.assignedTo) })),
        file: d.uploadedFiles[0] ? { id: d.uploadedFiles[0].id, uploadedAt: d.uploadedFiles[0].createdAt } : null,
      })),
    };
  }

  private async isComponentAssignee(ctx: TenantContext): Promise<boolean> {
    return !!(await this.prisma.user.findFirst({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) }, select: { id: true } }));
  }
}
