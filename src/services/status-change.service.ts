import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import type { TenantContext } from './documentation.service';
import type { ProcessComponentService } from './process-component.service';
import { addHistory, readText } from './component-deadline.service';
import { extras } from './component-holder.service';
import { addStatusHistory, EventLine, inWork, lastCycleStart, moveProcess, nextIn, openDates, presentList, resultOf, statusView, StatusView, STATUS_SELECT } from './component-status.service';
import { loadStatusLists } from './status-lists.service';
import { inOrder, pathFrom } from '../domain/status-rules';
import { toKey } from './case-planning.dates';
import { assigneeDisplayName, loadComponentAssignees } from '../utils/policy-assignment-shape';
import { BusinessRuleViolationError, ConflictError, ResourceNotFoundError, ValidationError } from '../types/exceptions';

export type Choice = { statusId: string; version: number; leadsTo: string; /** The page said that it completes the component. */ completes?: boolean; end?: 'NEXT' | 'FINAL' };
const key = (d: Date | null | undefined) => (d ? toKey(d) : null);

/** Choosing a status, ending a claim cycle, and undoing a cycle that was started by mistake. */
export class StatusChangeService {
  private readonly audit: AuditService;
  constructor(private readonly prisma: PrismaClient, private readonly components: ProcessComponentService) { this.audit = new AuditService(prisma); }

  /** All of it or nothing: the choice, its automatic moves, the end of a cycle or of the component, history, case event and audit. */
  async choose(ctx: TenantContext, selectionId: string, choice: Choice, viewAll: boolean): Promise<StatusView> {
    await this.prisma.$transaction(async (tx) => {
      const { docCase, cur } = await this.open(tx, ctx, selectionId, viewAll, choice.version);
      // An admin who changes the lists waits until this is saved, and this waits for them.
      await tx.$queryRaw`SELECT id FROM "ComponentStatusList" WHERE "tenantId" = ${ctx.tenantId}::uuid ORDER BY id FOR SHARE`;
      // Which list the component uses is read after the wait: it may have been given another one meanwhile.
      const { component } = await tx.docCasePolicyComponent.findFirstOrThrow({ where: { id: selectionId, tenantId: ctx.tenantId }, select: { component: { select: { statusListId: true } } } });
      const lists = await loadStatusLists(tx, ctx.tenantId), list = presentList(lists, component.statusListId);
      const chosen = list?.statuses.find(s => s.id === choice.statusId && !s.archived);
      if (!chosen) {
        if (lists.some(l => l.statuses.some(s => s.id === choice.statusId))) throw new ConflictError(); // archived, or the list was changed meanwhile
        throw new ResourceNotFoundError();
      }
      if (chosen.id === cur.statusId) throw new BusinessRuleViolationError('The component has this status already.');

      const { path } = pathFrom(list!.statuses, chosen), at = path.findIndex(s => s.startsNextCycle);
      if (at >= 0 && !choice.end) throw new BusinessRuleViolationError('This ends the claim cycle. Confirm that first.');
      const steps = choice.end === 'FINAL' && at >= 0 ? path.slice(0, at + 1) : path, last = steps.at(-1)!;
      if ((at < 0 && choice.end) || last.id !== choice.leadsTo || last.finishes !== !!choice.completes) throw new ConflictError(); // it leads somewhere else than the screen said

      const now = new Date(), dates = await openDates(tx, ctx.tenantId, selectionId), version = cur.statusVersion + 1, lines: EventLine[] = [];
      let { claimCycle, round } = cur;
      steps.forEach((s, i) => {
        lines.push({ kind: i ? 'AUTOMATIC' : 'SELECTED', claimCycle, round, from: i ? steps[i - 1] : cur.status, to: s });
        if (i !== at) return;
        if (choice.end === 'FINAL') return void lines.push({ kind: 'COMPLETED', claimCycle, round, to: s, reason: 'Final claim', ...resultOf(dates, now) });
        lines.push({ kind: 'CYCLE_ENDED', claimCycle, round, to: s, ...resultOf(dates, now) });
        claimCycle++; round++;
      });
      const completes = last.finishes || (at >= 0 && choice.end === 'FINAL');
      if (last.finishes) lines.push({ kind: 'COMPLETED', claimCycle, round, to: last, ...resultOf(dates, now) });

      await this.save(tx, ctx, selectionId, cur.statusVersion, { statusId: last.id, statusVersion: version, claimCycle, round });
      if (round !== cur.round) await tx.componentDeadline.updateMany({ where: { tenantId: ctx.tenantId, selectionId, closedAt: null }, data: { closedAt: now } });
      await addStatusHistory(tx, ctx, selectionId, version, now, lines);
      const on = { caseId: docCase.id, selectionId, now };
      if (cur.processStatus === 'NOT_STARTED' && !(await moveProcess(tx, this.audit, ctx, on, 'start', 'NOT_STARTED', 'IN_PROGRESS'))) throw new ConflictError();
      if (completes && !(await moveProcess(tx, this.audit, ctx, on, 'complete', 'IN_PROGRESS', 'COMPLETED'))) throw new ConflictError();
      await this.log(tx, ctx, docCase, selectionId, 'PROCESS_COMPONENT_STATUS_SELECTED', 'status', cur.status?.name ?? null, last.name, { chosen: chosen.name, claimCycle, ...(at >= 0 && { end: choice.end }) });
    });
    return this.view(ctx, selectionId);
  }

  /** Back to the cycle before, with its status and dates. Only adds: what came since is closed and stays readable. */
  async reverse(ctx: TenantContext, selectionId: string, version: number, why: unknown): Promise<StatusView> {
    const reason = readText(why, 'reason', 'Give the reason.');
    await this.prisma.$transaction(async (tx) => {
      const { docCase, cur } = await this.open(tx, ctx, selectionId, true, version);
      const start = await lastCycleStart(tx, ctx.tenantId, selectionId);
      if (!start) throw new BusinessRuleViolationError('There is no start of a claim cycle to reverse.');
      const { ended, back } = start, now = new Date(), next = cur.statusVersion + 1, round = cur.round + 1, mine = { tenantId: ctx.tenantId, selectionId };
      await this.save(tx, ctx, selectionId, cur.statusVersion, { statusId: back?.id ?? null, statusVersion: next, claimCycle: ended.claimCycle, round });
      await tx.componentDeadline.updateMany({ where: { ...mine, closedAt: null }, data: { closedAt: now } });
      const was = await tx.componentDeadline.findFirst({ where: { ...mine, round: ended.round } });
      if (was && ended.actualDate) {
        const { actualDate, proposedDate, noRoomReason, source } = was;
        await tx.componentDeadline.create({ data: { ...mine, round, actualDate, proposedDate, noRoomReason, source, setBy: ctx.userId, setAt: now } });
        await addHistory(tx, ctx, [{ selectionId, round, kind: 'DATED', payload: { actualDate: toKey(actualDate), proposedDate: key(proposedDate) } }], now);
      }
      await addStatusHistory(tx, ctx, selectionId, next, now, [{ kind: 'CYCLE_REVERSED', claimCycle: ended.claimCycle, round, from: cur.status, to: back, reason, reversesEventId: ended.id }]);
      await this.log(tx, ctx, docCase, selectionId, 'PROCESS_COMPONENT_CYCLE_REVERSED', 'cycle-reversed', cur.status?.name ?? null, back?.name ?? null, { reason, claimCycle: ended.claimCycle, before: cur.claimCycle });
    });
    return this.view(ctx, selectionId);
  }

  /** What the window shows. Read when it opens, and again when somebody else was faster. */
  async choices(ctx: TenantContext, selectionId: string, viewAll: boolean, mayReverse: boolean) {
    const sel = await this.components.readable(ctx, selectionId, viewAll, {
      ...STATUS_SELECT, policyAssignment: { select: { case: { select: { status: true, processHandoffState: true } } } },
      documentSources: { where: { deletedAt: null, document: { deletedAt: null } }, select: { document: { select: { id: true, processRequirementStatus: true } } } },
    });
    const window = inWork(sel.policyAssignment.case), mine = { tenantId: ctx.tenantId, selectionId };
    const [lists, dates, last, start] = await Promise.all([
      loadStatusLists(this.prisma, ctx.tenantId),
      this.prisma.componentDeadline.findFirst({ where: { ...mine, closedAt: null }, select: { proposedDate: true, actualDate: true } }),
      this.prisma.componentStatusEvent.findFirst({ where: mine, orderBy: [{ version: 'desc' }, { step: 'desc' }], select: { actorUserId: true, createdAt: true, toName: true } }),
      mayReverse && window && !extras.on && sel.processStatus !== 'COMPLETED' ? lastCycleStart(this.prisma, ctx.tenantId, selectionId) : null,
    ]);
    const list = presentList(lists, sel.component.statusListId), active = list ? inOrder(list.statuses).filter(s => !s.archived) : [];
    const [people, since] = await Promise.all([
      loadComponentAssignees(this.prisma, ctx.tenantId, last ? [last.actorUserId] : []),
      start ? this.prisma.componentStatusEvent.findMany({ where: { ...mine, version: { gt: start.ended.version }, kind: 'SELECTED' }, orderBy: { version: 'asc' }, select: { toName: true } }) : [],
    ]);
    const { proposedDate, actualDate, daysLate } = resultOf(dates, new Date());
    return {
      ...statusView(lists, sel, window),
      statusId: sel.statusId,
      version: sel.statusVersion,
      usualNextId: nextIn(list, sel.statusId)?.id ?? null,
      /** How it would be written down if the cycle or the component ended today. */
      today: { proposedDate: key(proposedDate), actualDate: key(actualDate), daysLate },
      missing: new Set(sel.documentSources.filter(d => d.document.processRequirementStatus !== 'RECEIVED_BY_PROCESS').map(d => d.document.id)).size,
      options: active.map(s => ({
        id: s.id, name: s.name, stage: s.stage,
        path: pathFrom(list!.statuses, s).path.map(p => ({ id: p.id, name: p.name, stage: p.stage, startsNextCycle: p.startsNextCycle, finishes: p.finishes })),
      })),
      last: last && { who: people.has(last.actorUserId) ? assigneeDisplayName(people.get(last.actorUserId)!) : null, at: last.createdAt, to: last.toName },
      ...(start && { reverse: {
        claimCycle: start.ended.claimCycle, status: start.back?.name ?? null, proposedDate: key(start.ended.proposedDate), actualDate: key(start.ended.actualDate),
        since: since.map(s => s.toName),
      } }),
    };
  }

  /** The component as both writes find it: in reach, its case locked and in work, not completed, and unchanged since the page was read. */
  private async open(tx: Prisma.TransactionClient, ctx: TenantContext, selectionId: string, viewAll: boolean, version: number) {
    const found = await this.components.holdForWork(tx, ctx, selectionId, viewAll);
    if (extras.on) throw new BusinessRuleViolationError('Statuses are not used while the deadline rules are on.');
    if (found.cur.statusVersion !== version) throw new ConflictError();
    if (found.cur.processStatus === 'COMPLETED') throw new BusinessRuleViolationError('This component is completed. Reopen it first.');
    return found;
  }

  private async save(tx: Prisma.TransactionClient, ctx: TenantContext, id: string, version: number, data: Prisma.DocCasePolicyComponentUncheckedUpdateManyInput) {
    const { count } = await tx.docCasePolicyComponent.updateMany({ where: { id, tenantId: ctx.tenantId, deletedAt: null, statusVersion: version }, data });
    if (!count) throw new ConflictError();
  }

  private async log(tx: Prisma.TransactionClient, ctx: TenantContext, docCase: { id: string; caseNumber: string | null }, selectionId: string, eventType: string, action: string, from: string | null, to: string | null, more: Record<string, unknown>) {
    await tx.docCaseEvent.create({ data: { tenantId: ctx.tenantId, caseId: docCase.id, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED', actorUserId: ctx.userId, payload: { selectionId, from, to, action } } });
    await this.audit.appendInTx(tx, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType, entityType: 'DocCasePolicyComponent', entityId: selectionId, operation: 'UPDATE',
      payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, from, to, ...more },
    });
  }

  private async view(ctx: TenantContext, selectionId: string): Promise<StatusView> {
    const [lists, row] = await Promise.all([loadStatusLists(this.prisma, ctx.tenantId), this.prisma.docCasePolicyComponent.findFirstOrThrow({ where: { id: selectionId, tenantId: ctx.tenantId }, select: STATUS_SELECT })]);
    return statusView(lists, row, true);
  }
}

export function readChoice(body: Record<string, unknown>, uuid: (v: unknown, message: string) => string): Choice {
  if (body.end !== undefined && body.end !== 'NEXT' && body.end !== 'FINAL') throw new ValidationError('end must be NEXT or FINAL.');
  return { statusId: uuid(body.statusId, 'Choose a status.'), version: readVersion(body.version), leadsTo: uuid(body.leadsTo, 'leadsTo must be a status.'), completes: body.completes === true, end: body.end };
}
export function readVersion(v: unknown): number {
  if (!Number.isInteger(v)) throw new ValidationError('version must be a whole number.');
  return v as number;
}
