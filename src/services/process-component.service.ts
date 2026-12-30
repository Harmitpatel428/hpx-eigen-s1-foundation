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
import { addHistory, calendarFor, changeDates, datesForAssign, deadlineHistory, NOT_ON, readDay, readText, saveAssignment, saveTwoDates, wrong } from './component-deadline.service';
import { Before, type ClosingView, type DeadlineView, HoldRow, type HoldView, holdViews, loadBoard, loadStandIns, extras, NO_REQUEST, Recorded, recordActs, settleBefore, stopAnswererOf, waitsForCheck } from './component-holder.service';
import { dmy, proposedError } from '../domain/deadline';
import { stepError } from '../domain/holder';
import { addStatusHistory, beforeCompletion, inWork, loadResults, moveProcess, openDates, resultOf, STATUS_SELECT, statusHistory, StatusView, statusView } from './component-status.service';
import { loadStatusLists } from './status-lists.service';
import { today as indiaToday } from '../domain/billing';
import { toKey } from './case-planning.dates';
import { ComponentAssignee, loadComponentAssignees, assigneeDisplayName } from '../utils/policy-assignment-shape';
import { handedToProcessWhere } from '../utils/process-case-visibility.helper';

export type ComponentWriteResult = {
  selectionId: string;
  assignedTo: string | null;
  processStatus: ComponentProcessStatus;
};

export type ShownDates = { proposedDate: string | null; actualDate: string | null };
/** As sent by the page; undefined when an ordinary assignment is meant. */
export function readShown(v: unknown): ShownDates | undefined {
  if (v === undefined) return undefined;
  const o = (v ?? {}) as Record<string, unknown>, ok = (d: unknown) => d === null || typeof d === 'string';
  if (typeof v !== 'object' || !ok(o.proposedDate) || !ok(o.actualDate)) throw new ValidationError('onlyDates must be the two dates shown.');
  return { proposedDate: o.proposedDate as string | null, actualDate: o.actualDate as string | null };
}
export type BulkAssignResult = { caseId: string; assignedTo: string; changed: number; unchanged: number };

export type MyComponentRow = StatusView & {
  selectionId: string;
  componentName: string;
  isMandatory: boolean;
  policyName: string;
  processStatus: ComponentProcessStatus;
  case: { id: string; caseNumber: string | null; company: string | null; frozen: boolean };
  requirementStatuses: (ProcessRequirementStatus | null)[];
  /** The two dates: every firm. */
  deadline?: DeadlineView | null;
  /** Only while the old deadline rules run for the firm. */
  holder?: HoldView | null;
  closing?: ClosingView | null;
};

export type ComponentDetail = StatusView & {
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
  /** The two dates: every firm. */
  deadline?: DeadlineView | null;
  /** Only while the old deadline rules run for the firm. */
  holder?: HoldView | null;
  closing?: ClosingView | null;
  calendar?: Awaited<ReturnType<typeof calendarFor>>;
};

/** While somebody checks a filing, what they check stays as it is. */
export function requireNotFiled(row: HoldRow | undefined) {
  if (row?.open && waitsForCheck(row)) throw new BusinessRuleViolationError('This component is filed. Check the filing first.');
}

/** Why nothing can be done on it any more, in words. */
const over = (row: HoldRow) => new BusinessRuleViolationError(row.stoppedAt ? 'This component is stopped.' : row.processStatus === 'COMPLETED' ? 'This component is finished.' : 'This case is finished.');
/** Finished work is not given to anybody: a new government date starts it again. */
function requireAssignable(row: HoldRow) {
  if (!row.open) throw over(row);
  requireNotFiled(row);
}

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
   * `onlyDates`: the dates the page showed. The person is then not given anything: if somebody else has the
   * component by now, or other dates were entered, it is refused.
   */
  async assign(ctx: TenantContext, selectionId: string, assigneeUserId: string, dates?: unknown, onlyDates?: ShownDates): Promise<ComponentWriteResult> {
    const out = await this.prisma.$transaction(async (tx) => {
      const sel = await this.findSelection(tx, ctx, selectionId);
      const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);
      const before = await settleBefore(tx, ctx, [selectionId]);
      before?.settled.forEach(requireAssignable);

      if (onlyDates) { // read again under the lock
        const [now, open] = await Promise.all([tx.docCasePolicyComponent.findFirst({ where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null }, select: { assignedTo: true } }), openDates(tx, ctx.tenantId, selectionId)]);
        const same = (d: Date | null | undefined, shown: string | null) => (d ? toKey(d) : null) === shown;
        if (now?.assignedTo !== assigneeUserId || !same(open?.proposedDate, onlyDates.proposedDate) || !same(open?.actualDate, onlyDates.actualDate)) throw new ConflictError();
        sel.assignedTo = assigneeUserId;
      } else await this.requireComponentAssignee(tx, ctx, assigneeUserId);

      const fresh = await datesForAssign(tx, ctx, before, [selectionId], new Map(dates == null ? [] : [[selectionId, dates]]));

      const previous = sel.assignedTo;
      if (previous === assigneeUserId) {
        await this.saveGiven(tx, ctx, before, assigneeUserId, fresh, [], docCase);
        return { result: { selectionId, assignedTo: previous, processStatus: sel.processStatus }, notify: null };
      }

      const upd = await tx.docCasePolicyComponent.updateMany({
        where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null, assignedTo: previous },
        data: { assignedTo: assigneeUserId, assignedAt: before?.now ?? new Date(), assignedBy: ctx.userId },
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
      await this.saveGiven(tx, ctx, before, assigneeUserId, fresh, [{ id: selectionId, assignedTo: previous }], docCase);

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
      const before = await settleBefore(tx, ctx, selectionIds);
      const ids = Prisma.join(selectionIds.map(id => Prisma.sql`${id}::uuid`));
      const rows = await tx.$queryRaw<Array<{ id: string; assignedTo: string | null }>>`
        SELECT pc.id, pc."assignedTo" FROM "DocCasePolicyComponent" pc
        JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."deletedAt" IS NULL
        WHERE pc.id IN (${ids}) AND pc."caseId" = ${caseId}::uuid AND pc."tenantId" = ${ctx.tenantId}::uuid AND pc."deletedAt" IS NULL
        ORDER BY pc.id FOR UPDATE OF pc`;

      const plan = planBulkAssign(selectionIds, rows, caseAssignBlock(docCase.status, docCase.processHandoffState), assigneeUserId);
      if (plan.rejected.length) throw new BulkAssignRejectedError(plan.rejected);
      before?.settled.forEach(requireAssignable);
      await this.requireComponentAssignee(tx, ctx, assigneeUserId);
      const fresh = await datesForAssign(tx, ctx, before, selectionIds, dates, true);

      const changed = plan.changed.length;
      if (changed > 0) {
        await tx.docCasePolicyComponent.updateMany({
          where: { id: { in: plan.changed.map(r => r.id) }, tenantId: ctx.tenantId },
          data: { assignedTo: assigneeUserId, assignedAt: before?.now ?? new Date(), assignedBy: ctx.userId },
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
      await this.saveGiven(tx, ctx, before, assigneeUserId, fresh, plan.changed, docCase);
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

  /** Dates, history and Holder of an assignment. Nothing to do while the firm has deadlines off. */
  private async saveGiven(
    tx: Prisma.TransactionClient, ctx: TenantContext, before: Before | null, to: string,
    fresh: Awaited<ReturnType<typeof datesForAssign>>, changed: { id: string; assignedTo: string | null }[], docCase: { id: string; caseNumber: string | null },
  ) {
    if (!extras.on) return saveTwoDates(tx, this.audit, ctx, to, fresh, changed, docCase);
    if (!before) return;
    await saveAssignment(tx, this.audit, ctx, to, fresh, changed, docCase, before);
    const by = { by: ctx.userId, at: before.now };
    await recordActs(tx, ctx, before, new Map<string, Recorded>([
      ...[...fresh.keys()].map((id): [string, Recorded] => [id, { act: { kind: 'ANSWER', ...by }, patch: NO_REQUEST }]),
      ...changed.map((c): [string, Recorded] => [c.id, { act: { kind: 'GIVE', to, ...by }, patch: { ...NO_REQUEST, stepText: null, stepOn: null, acceptedAt: to === ctx.userId ? before.now : null } }]),
    ]));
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

  /**
   * For the dates and the answers: the component still has to be filed, its case is locked and what happened until now
   * is worked out. A case that is not in Process now is open only to who sees every Documentation case.
   */
  async openComponent(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string, documentation: boolean) {
    const found = await this.reach(tx, ctx, selectionId, documentation);
    if (!found.row.open) throw over(found.row);
    return found;
  }

  /** The same for a component that may be finished already. */
  async reach(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string, documentation: boolean, completedToo = false): Promise<{ docCase: { id: string; caseNumber: string | null; status: DocCaseStatus; processHandoffState: ProcessHandoffState }; before: Before; row: HoldRow }> {
    const sel = await this.findSelection(tx, ctx, selectionId);
    const docCase = await this.lockCase(tx, ctx, sel.caseId);
    const before = await settleBefore(tx, ctx, [selectionId]);
    const block = caseAssignBlock(docCase.status, docCase.processHandoffState);
    if (block && !documentation && !(completedToo && block === 'CASE_FROZEN')) {
      const handed = await tx.docCase.count({ where: { id: docCase.id, tenantId: ctx.tenantId, AND: [handedToProcessWhere] } });
      if (!handed) throw new ResourceNotFoundError();
      throw new BusinessRuleViolationError('Components can only be changed while the case is being processed.');
    }
    if (!before) throw new BusinessRuleViolationError(NOT_ON);
    return { docCase, before, row: before.settled.get(selectionId)! };
  }

  /** Move a component's Proposed Date, or both dates when the government moved its own. It answers a request for more days. */
  async changeDates(ctx: TenantContext, selectionId: string, body: Record<string, unknown>, documentation: boolean): Promise<DeadlineView> {
    return this.prisma.$transaction(async (tx) => {
      const { docCase, before, row } = await this.openComponent(tx, ctx, selectionId, documentation);
      requireNotFiled(row);
      const view = await changeDates(tx, this.audit, ctx, before, selectionId, body, docCase);
      await recordActs(tx, ctx, before, new Map([[selectionId, { act: { kind: 'ANSWER', by: ctx.userId, at: before.now }, patch: NO_REQUEST }]]));
      return view;
    });
  }

  /** The first dates of a component that is given to nobody yet, also while the case is in Documentation. */
  async firstDates(ctx: TenantContext, selectionId: string, body: Record<string, unknown>, documentation: boolean): Promise<HoldView & { deadline: DeadlineView }> {
    return this.prisma.$transaction(async (tx) => {
      const { docCase, before, row } = await this.openComponent(tx, ctx, selectionId, documentation);
      const fresh = await datesForAssign(tx, ctx, before, [selectionId], new Map([[selectionId, body]]));
      await this.saveGiven(tx, ctx, before, row.assignedTo ?? ctx.userId, fresh, [], docCase);
      const board = (await loadBoard(tx, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll: true }, before.now))!;
      return { ...board.holders[selectionId]!, deadline: board.dates[selectionId]! };
    });
  }

  /** One answer: its line in the history, the Holder it leads to, and what the reader sees after it. */
  private async answer(
    tx: Prisma.TransactionClient, ctx: TenantContext, before: Before, selectionId: string, viewAll: boolean,
    line: Pick<Parameters<typeof addHistory>[2][number], 'kind' | 'payload'>, done: Recorded,
  ): Promise<HoldView> {
    await addHistory(tx, ctx, [{ selectionId, round: before.settled.get(selectionId)!.round, ...line }], before.now);
    await recordActs(tx, ctx, before, new Map([[selectionId, done]]));
    return this.viewNow(tx, ctx, before, selectionId, viewAll);
  }

  private async viewNow(tx: Prisma.TransactionClient, ctx: TenantContext, before: Before, selectionId: string, viewAll: boolean): Promise<HoldView> {
    return (await holdViews(tx, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll }, before.now))[selectionId]!;
  }

  /** Read under the lock: a page that is still open may belong to who had it before. */
  async requireMine(tx: Prisma.TransactionClient, ctx: TenantContext, row: HoldRow) {
    if (row.assignedTo !== ctx.userId || !(await tx.user.count({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) } }))) throw new ResourceNotFoundError();
  }

  /** "I have it." Pressed again it changes nothing; pressed late it brings the person back. */
  async accept(ctx: TenantContext, selectionId: string): Promise<HoldView> {
    return this.prisma.$transaction(async (tx) => {
      await this.requireAssignee(tx, ctx, selectionId);
      const { before, row } = await this.openComponent(tx, ctx, selectionId, false);
      await this.requireMine(tx, ctx, row);
      requireNotFiled(row);
      if (row.acceptedAt && row.hold?.holderId === ctx.userId) return this.viewNow(tx, ctx, before, selectionId, false);
      return this.answer(tx, ctx, before, selectionId, false, { kind: 'ACCEPTED', payload: {} }, { act: { kind: 'ANSWER', by: ctx.userId, at: before.now }, patch: { acceptedAt: before.now } });
    });
  }

  /** What happens next, and when. Staff only for their own component, while they are the one who has to act. */
  async nextStep(ctx: TenantContext, selectionId: string, body: Record<string, unknown>, may: { viewAll: boolean; documentation: boolean }): Promise<HoldView> {
    return this.prisma.$transaction(async (tx) => {
      if (!may.viewAll) await this.requireAssignee(tx, ctx, selectionId);
      const { before, row } = await this.openComponent(tx, ctx, selectionId, may.viewAll && may.documentation);
      if (!may.viewAll) {
        await this.requireMine(tx, ctx, row);
        if (row.hold?.holderId !== ctx.userId) throw new ResourceNotFoundError();
      }
      if (row.askDay && !row.askNo) throw new BusinessRuleViolationError('Answer the request for more days first.');
      if (stopAnswererOf(row, before.standIns, before.now) === ctx.userId) throw new BusinessRuleViolationError('Answer the request to stop first.');
      const text = readText(body.text, 'text', 'Say what happens next.', 200), day = readDay(body.day, 'day', 'Choose a day.'), today = indiaToday(before.now);
      const error = stepError(day, { actual: row.actualDate, proposed: row.proposedDate }, today, before.standIns.cal);
      if (error) throw wrong('day', error);
      return this.answer(tx, ctx, before, selectionId, may.viewAll, { kind: 'NEXT_STEP', payload: { text, day: toKey(day) } }, {
        act: { kind: 'STEP', day, newPaper: row.received > (row.papers ?? 0), by: ctx.userId, at: before.now },
        patch: { stepText: text, stepOn: today, papers: row.received },
      });
    });
  }

  /** The assignee asks for a later Proposed Date. Only a day a manager could save. */
  async askMoreDays(ctx: TenantContext, selectionId: string, body: Record<string, unknown>): Promise<HoldView> {
    return this.prisma.$transaction(async (tx) => {
      await this.requireAssignee(tx, ctx, selectionId);
      const { before, row } = await this.openComponent(tx, ctx, selectionId, false);
      await this.requireMine(tx, ctx, row);
      requireNotFiled(row);
      if (!row.actualDate || !row.proposedDate) throw new BusinessRuleViolationError('This component has no Proposed Date to move.');
      if (row.askDay && !row.askNo) throw new ConflictError();
      const { cal, safety } = before.standIns, day = readDay(body.day, 'day', 'Choose a day.');
      const error = day <= row.proposedDate ? `Choose a day after ${dmy(row.proposedDate)}, the present Proposed Date.` : proposedError(day, row.actualDate, indiaToday(before.now), cal, safety);
      if (error) throw wrong('day', error);
      const reason = readText(body.reason, 'reason', 'Give the reason.');
      return this.answer(tx, ctx, before, selectionId, false, { kind: 'DAYS_ASKED', payload: { day: toKey(day), reason } }, {
        act: { kind: 'ANSWER', by: ctx.userId, at: before.now }, patch: { askDay: day, askReason: reason, askBy: ctx.userId, askAt: before.now, askNo: null },
      });
    });
  }

  /** No, with its reason; the dates stay. Yes is a new date (changeDates). */
  async refuseMoreDays(ctx: TenantContext, selectionId: string, body: Record<string, unknown>, may: { viewAll: boolean; documentation: boolean }): Promise<HoldView> {
    return this.prisma.$transaction(async (tx) => {
      if (!may.viewAll) throw new ResourceNotFoundError();
      const { before, row } = await this.openComponent(tx, ctx, selectionId, may.documentation);
      if (!row.askDay || row.askNo) throw new ConflictError();
      const reason = readText(body.reason, 'reason', 'Give the reason.');
      return this.answer(tx, ctx, before, selectionId, true, { kind: 'DAYS_REFUSED', payload: { day: toKey(row.askDay), reason } }, { act: { kind: 'ANSWER', by: ctx.userId, at: before.now }, patch: { askNo: reason } });
    });
  }

  /** Before any lock: a component that is not theirs is a plain 404, whatever state it is in. */
  async requireAssignee(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string) {
    const sel = await this.findSelection(tx, ctx, selectionId);
    if (sel.assignedTo !== ctx.userId) throw new ResourceNotFoundError();
  }

  /** What happened to a component's dates. The route lets managers in only (view-all); every miss is the same 404. */
  async history(ctx: TenantContext, selectionId: string, documentation: boolean) {
    const sel = await this.prisma.docCasePolicyComponent.findFirst({
      where: {
        id: selectionId, tenantId: ctx.tenantId, deletedAt: null,
        policyAssignment: { deletedAt: null, case: { deletedAt: null, ...(documentation ? {} : { AND: [handedToProcessWhere] }) } },
      },
      select: { id: true },
    });
    if (!sel) throw new ResourceNotFoundError();
    const [dates, statuses] = await Promise.all([deadlineHistory(this.prisma, ctx.tenantId, selectionId), statusHistory(this.prisma, ctx.tenantId, selectionId, 500)]);
    return [...statuses, ...dates].sort((a, b) => b.at.getTime() - a.at.getTime()); // each part keeps its own order within one moment
  }

  /**
   * A component somebody works on: theirs (E-component) or any with view-all, its case locked and in the Window,
   * read again under the lock so nothing acts on an old copy.
   */
  async holdForWork(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string, canViewAll: boolean) {
    const sel = await this.findSelection(tx, ctx, selectionId);
    if (!canViewAll) {
      const mine = sel.assignedTo === ctx.userId
        && !!(await tx.user.findFirst({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) }, select: { id: true } }));
      if (!mine) throw new ResourceNotFoundError();
    }
    const docCase = await this.lockCaseInWindow(tx, ctx, sel.caseId);
    const cur = await tx.docCasePolicyComponent.findFirst({
      where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null },
      select: { ...STATUS_SELECT, assignedTo: true, round: true, status: { select: { id: true, name: true } } },
    });
    // Ownership again: a concurrent reassign may have moved it.
    if (!cur || (!canViewAll && cur.assignedTo !== ctx.userId)) throw new ResourceNotFoundError();
    return { docCase, cur };
  }

  /** Start / complete / reopen a component. Assignee (E-component) or view-all only; Window only. */
  async transition(ctx: TenantContext, selectionId: string, action: ComponentAction, canViewAll: boolean, /** What the page showed; an old tab sends none. */ shown?: number): Promise<ComponentWriteResult> {
    return this.prisma.$transaction(async (tx) => {
      const { docCase, cur } = await this.holdForWork(tx, ctx, selectionId, canViewAll);
      const before = await settleBefore(tx, ctx, [selectionId]);

      if (before && action !== 'start') throw new BusinessRuleViolationError(action === 'complete' ? 'Enter the filing. Somebody else then checks it.' : 'This component is finished. A new government date starts it again.');

      const row = before?.settled.get(selectionId);
      if (row?.stoppedAt) throw over(row);

      if (shown !== undefined && shown !== cur.statusVersion) throw new ConflictError();
      const from = cur.processStatus;
      const to = nextComponentStatus(action, from);
      if (!to) throw new BusinessRuleViolationError(`Cannot ${action} a component that is ${from}.`);

      const now = before?.now ?? new Date(), version = cur.statusVersion + 1, { claimCycle, round } = cur;
      if (!(await moveProcess(tx, this.audit, ctx, { caseId: docCase.id, selectionId, now }, action, from, to))) throw new ConflictError();
      const back = action === 'reopen' ? await beforeCompletion(tx, ctx.tenantId, selectionId) : undefined;
      await tx.docCasePolicyComponent.updateMany({ where: { id: selectionId, tenantId: ctx.tenantId }, data: { statusVersion: version, ...(back !== undefined && { statusId: back?.id ?? null }) } });
      if (action === 'complete') await addStatusHistory(tx, ctx, selectionId, version, now, [{ kind: 'COMPLETED', claimCycle, round, to: cur.status, ...resultOf(await openDates(tx, ctx.tenantId, selectionId), now) }]);
      if (action === 'reopen') await addStatusHistory(tx, ctx, selectionId, version, now, [{ kind: 'REOPENED', claimCycle, round, from: cur.status, to: back === undefined ? cur.status : back }]);
      if (before) await recordActs(tx, ctx, before, new Map([[selectionId, { act: { kind: 'ANSWER', by: ctx.userId, at: before.now } }]]));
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
    const found = this.prisma.docCasePolicyComponent.findMany({
      where: { ...mine, policyAssignment: handedOver },
      orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
      select: { ...STATUS_SELECT, policyAssignmentId: true, component: { select: { name: true, isMandatory: true, statusListId: true } } },
    }).then(rows => rows); // one real promise: a Prisma query asks again each time it is awaited
    const [rows, lists, results, policies, required, board] = await Promise.all([
      found,
      loadStatusLists(this.prisma, ctx.tenantId),
      found.then(rows => loadResults(this.prisma, ctx.tenantId, rows)),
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
      // Deadlines need only the ids, so they do not wait for the other two questions.
      Promise.all([found, loadStandIns(this.prisma, ctx.tenantId)]).then(([rows, standIns]) =>
        loadBoard(this.prisma, ctx.tenantId, rows.map(r => r.id), { userId: ctx.userId, viewAll: false }, new Date(), standIns)),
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
        ...statusView(lists, r, c.processHandoffState === ProcessHandoffState.ACCEPTED, results.get(r.id)),
        ...(board && { deadline: board.dates[r.id] ?? null, ...(extras.on && { holder: board.holders[r.id] ?? null, closing: board.closing[r.id] ?? null }) }),
      }];
    });
  }

  /**
   * One component as this reader may see it, and only the columns asked for: view-all any selection on a case handed to
   * Process, anyone else their own, while in E-component. Every miss is the same 404.
   */
  async readable<S extends Prisma.DocCasePolicyComponentSelect>(ctx: TenantContext, selectionId: string, canViewAll: boolean, select: S) {
    const sel = await this.prisma.docCasePolicyComponent.findFirst({
      where: {
        id: selectionId, tenantId: ctx.tenantId, deletedAt: null,
        ...(canViewAll ? {} : { assignedTo: ctx.userId }),
        policyAssignment: {
          deletedAt: null,
          case: { deletedAt: null, ...(canViewAll ? { AND: [handedToProcessWhere] } : { status: DocCaseStatus.TRANSFERRED_TO_PROCESS }) },
        },
      },
      select,
    });
    if (!sel || (!canViewAll && !(await this.isComponentAssignee(ctx)))) throw new ResourceNotFoundError();
    return sel as Prisma.DocCasePolicyComponentGetPayload<{ select: S }>;
  }

  /**
   * One component with its linked requirements. View-all sees any selection on a case handed to Process; anyone else
   * only their own, while ∈ E-component, on a Window/Frozen case. Every miss is the same 404.
   */
  async getComponent(ctx: TenantContext, selectionId: string, canViewAll: boolean): Promise<ComponentDetail> {
    const sel = await this.readable(ctx, selectionId, canViewAll, {
        ...STATUS_SELECT, assignedTo: true, assignedAt: true,
        component: { select: { name: true, isMandatory: true, statusListId: true } },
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
    });

    const docs = uniqueDocs(sel.documentSources);
    const userIds = [sel.assignedTo, ...docs.flatMap(d => d.componentSources.map(s => s.policyComponent.assignedTo))]
      .filter((x): x is string => !!x);
    const [assignees, lists, results, board] = await Promise.all([
      loadComponentAssignees(this.prisma, ctx.tenantId, userIds),
      loadStatusLists(this.prisma, ctx.tenantId),
      loadResults(this.prisma, ctx.tenantId, [sel]),
      loadBoard(this.prisma, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll: canViewAll }),
    ]);
    const calendar = extras.on && board ? await calendarFor(this.prisma, ctx.tenantId, board.safety) : null;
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
      ...statusView(lists, sel, inWork(sel.policyAssignment.case), results.get(sel.id)),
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
      ...(board && { deadline: board.dates[selectionId] ?? null }),
      ...(board && calendar && { holder: board.holders[selectionId] ?? null, closing: board.closing[selectionId] ?? null, calendar }), // with these the page shows the old rules
    };
  }

  private async isComponentAssignee(ctx: TenantContext): Promise<boolean> {
    return !!(await this.prisma.user.findFirst({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) }, select: { id: true } }));
  }
}
