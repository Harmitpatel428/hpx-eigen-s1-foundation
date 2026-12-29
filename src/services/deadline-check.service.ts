import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import { isWorkingDay, toKey } from './case-planning.dates';
import type { TenantContext } from './documentation.service';
import { calendarFor, NOT_ON, readDay } from './component-deadline.service';
import { answererOf, countOpen, HoldRow, HoldView, loadHolds, loadNames, loadStandIns, StandIns, standsIn, viewOf } from './component-holder.service';
import { DeadlineState, deadlineState } from '../domain/deadline';
import { indiaDay, indiaMoment, mayClose, stepError } from '../domain/holder';
import { AuthorizationError, BusinessRuleViolationError, ConflictError, ValidationError } from '../types/exceptions';

export const LISTS = ['decide', 'soon', 'undated', 'closed'] as const;
export type ListName = (typeof LISTS)[number];
const PAGE = 50;
type Tx = Prisma.TransactionClient;
type Line = HoldRow & { state: DeadlineState; closedDay: boolean; onList: boolean; decided: boolean };
type Decision = { kind: string; who: string | null; toName: string | null; text: string | null; day: string | null; actualDate: string | null; proposedDate: string | null };
/** Asked again by another question, to notice when the list itself is broken. Replaced in one test. */
type Counter = typeof countOpen;

const RANK: Record<DeadlineState, number> = { PAST_ACTUAL: 0, DUE_SOON: 1, PAST_PROPOSED: 1, UNDATED: 2, NOT_DUE: 3 };
const RISK: DeadlineState[] = ['PAST_ACTUAL', 'PAST_PROPOSED', 'DUE_SOON', 'UNDATED', 'NOT_DUE'];
const far = (d: Date | null) => d?.getTime() ?? Infinity;
const byDay = (a: Date | null, b: Date | null) => (far(a) === far(b) ? 0 : far(a) - far(b));

/** Section 4.6 of the plan: whether a component needs a decision today, and whether it has one. */
function lineOf(r: HoldRow, s: StandIns, today: Date): Line {
  // Giving it to someone asks that person anew, so the Holder rules do not count it as answered; the list does.
  const givenToday = r.inProcess && !!r.assignedAt && r.assignedAt >= indiaMoment(today, '00:00');
  const state = deadlineState(r.actualDate, r.proposedDate, today, s.cal), step = r.hold!.stepDay, answered = r.hold!.answeredOn ?? null;
  const acted = answered?.getTime() === today.getTime() || givenToday;
  const asked = !!r.askDay && !r.askNo;
  const closedDay = !!r.proposedDate && r.proposedDate >= today && !isWorkingDay(r.proposedDate, s.cal);
  const stepCame = !!step && step <= today && (acted || !answered || answered < step);
  const needs = asked || state !== 'NOT_DUE' || closedDay || stepCame || r.hold!.holderId === s.trio[0];
  // A day chosen earlier counts only while it could still be chosen: the dates or the office days may have changed since.
  const later = !!step && step > today && !stepError(step, r.facts, today, s.cal);
  return { ...r, state, closedDay, onList: needs && (asked || acted || !later), decided: !asked && (acted || later) };
}

/** The Keeper's list of the day. Nothing here changes a component; closing writes who looked at it, and when. */
export class DeadlineCheckService {
  private readonly audit: AuditService;
  constructor(private readonly prisma: PrismaClient, private readonly count: Counter = countOpen) { this.audit = new AuditService(prisma); }

  /**
   * ponytail: every open component of the firm is worked out for each request, then sorted and cut here. Fine up to a
   * few thousand; beyond that keep the state in a column.
   */
  private async today(db: Tx, tenantId: string, now: Date) {
    const standIns = await loadStandIns(db, tenantId);
    if (!standIns) throw new BusinessRuleViolationError(NOT_ON);
    const rows = await loadHolds(db, tenantId, standIns, 'ALL', now), counted = await this.count(db, tenantId), day = indiaDay(now);
    return { standIns, lines: rows.map(r => lineOf(r, standIns, day)), complete: counted === rows.length, day };
  }

  async list(ctx: TenantContext, opts: { list: ListName; page: number; documentation: boolean }, now = new Date()) {
    const { tenantId } = ctx;
    // One picture of the database, so that a save between the two counts cannot look like a broken list.
    const { standIns: s, lines: all, complete, day, check, closedIds } = await this.prisma.$transaction(async tx => ({
      ...(await this.today(tx, tenantId, now)),
      check: await tx.deadlineDayCheck.findUnique({ where: { tenantId_day: { tenantId, day: indiaDay(now) } } }),
      closedIds: await this.closedIds(tx, tenantId, opts.documentation),
    }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20000 });

    const seen = all.filter(l => opts.documentation || l.handed);
    const decide = seen.filter(l => l.onList).sort((a, b) => RANK[a.state] - RANK[b.state] || byDay(a.actualDate, b.actualDate) || (a.id < b.id ? -1 : 1));
    const soon = seen.filter(l => !l.onList && l.state === 'NOT_DUE').sort((a, b) => byDay(a.proposedDate, b.proposedDate) || (a.id < b.id ? -1 : 1));
    const undated = seen.filter(l => l.state === 'UNDATED');
    const from = (opts.page - 1) * PAGE;
    const rows = opts.list === 'closed'
      ? await this.closedRows(tenantId, s, closedIds.slice(from, from + PAGE), now)
      : { decide, soon, undated }[opts.list].slice(from, from + PAGE);
    const { may, then } = this.closing(s, now);
    const names = await loadNames(this.prisma, tenantId, [check?.closedBy, ...may, then?.id]);
    return {
      day: toKey(day),
      counts: { decide: decide.length, soon: soon.length, undated: undated.length, closed: closedIds.length, late: seen.filter(l => l.state === 'PAST_ACTUAL').length, open: seen.length },
      total: opts.list === 'decide' ? decide.length : opts.list === 'closed' ? closedIds.length : { soon, undated }[opts.list].length,
      decided: decide.filter(l => l.decided).length,
      page: opts.page, pageSize: PAGE,
      complete,
      closed: check ? { by: names.get(check.closedBy) ?? null, mine: check.closedBy === ctx.userId, at: check.closedAt.toISOString(), lines: check.lines } : null,
      mayClose: may.includes(ctx.userId),
      closers: may.map(id => names.get(id) ?? ''),
      then: then && { at: then.at, name: names.get(then.id) ?? '' },
      calendar: await calendarFor(this.prisma, tenantId, s.safety, now),
      lines: await this.shape(ctx, s, rows, now),
    };
  }

  /** Who may close it now, and who joins them next. */
  private closing(s: StandIns, now: Date) {
    const may = mayClose(now, s.trio, standsIn(s));
    const next = (['13:00', '16:00'] as const).map(at => ({ at, moment: indiaMoment(indiaDay(now), at) })).filter(x => x.moment > now)
      .flatMap(x => mayClose(x.moment, s.trio, standsIn(s)).filter(id => !may.includes(id)).map(id => ({ at: x.at, id })))[0];
    return { may, then: next ?? null };
  }

  /** Finished, with dates: newest first. */
  private async closedIds(db: Tx, tenantId: string, documentation: boolean): Promise<string[]> {
    const handed = documentation ? Prisma.empty : Prisma.sql`AND (c.status IN ('PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS', 'RETURNED_TO_DOCUMENTATION') OR c."processHandoffState" <> 'NONE' OR c."transferredAt" IS NOT NULL)`;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT pc.id FROM "DocCasePolicyComponent" pc
      JOIN "ComponentDeadline" dl ON dl."selectionId" = pc.id AND dl."tenantId" = pc."tenantId" AND dl."closedAt" IS NULL
      JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."tenantId" = pc."tenantId" AND pa."deletedAt" IS NULL
      JOIN "DocCase" c ON c.id = pc."caseId" AND c."tenantId" = pc."tenantId" AND c."deletedAt" IS NULL
      JOIN "Lead" l ON l.id = c."leadId" AND l."tenantId" = pc."tenantId" AND l."deletedAt" IS NULL
      WHERE pc."tenantId" = ${tenantId}::uuid AND pc."deletedAt" IS NULL AND pc."processStatus" = 'COMPLETED' ${handed}
      ORDER BY pc."statusChangedAt" DESC NULLS LAST, pc.id`;
    return rows.map(r => r.id);
  }

  private async closedRows(tenantId: string, s: StandIns, ids: string[], now: Date) {
    const rows = new Map((await loadHolds(this.prisma, tenantId, s, ids, now)).map(r => [r.id, r]));
    return ids.flatMap(id => { const r = rows.get(id); return r ? [{ ...r, state: 'COMPLETED' as const, closedDay: false, decided: false }] : []; });
  }

  /** Names and words only for the lines of this page. */
  private async shape(ctx: TenantContext, s: StandIns, rows: (Omit<Line, 'state' | 'onList'> & { state: DeadlineState | 'COMPLETED' })[], now: Date) {
    const ids = rows.map(r => r.id), { tenantId } = ctx;
    if (!ids.length) return [];
    const [parts, events] = await Promise.all([
      this.prisma.docCasePolicyComponent.findMany({
        where: { tenantId, id: { in: ids } },
        select: {
          id: true, component: { select: { name: true } },
          policyAssignment: { select: { caseType: { select: { name: true } }, case: { select: { caseNumber: true, status: true, lead: { select: { company: true, firstName: true, lastName: true } } } } } },
          deadlines: { where: { closedAt: null }, select: { noRoomReason: true } },
        },
      }),
      this.prisma.componentDeadlineEvent.findMany({
        where: { tenantId, selectionId: { in: rows.filter(r => r.decided).map(r => r.id) }, kind: { not: 'HOLDER_CHANGED' }, createdAt: { gte: indiaMoment(indiaDay(now), '00:00') } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const payload = (e: { payload: Prisma.JsonValue }) => e.payload as Record<string, unknown>, text = (v: unknown) => (typeof v === 'string' ? v : null);
    const partOf = new Map(parts.map(p => [p.id, p])), last = new Map(events.map(e => [e.selectionId, e]));
    const names = await loadNames(this.prisma, tenantId, [
      ...rows.flatMap(r => [r.hold?.holderId, r.assignedTo, r.askBy, answererOf(r, s, now)]), ...events.flatMap(e => [e.actorUserId, text(payload(e).to)]),
    ]);
    const name = (id: string | null) => (id && names.get(id)) || null;
    return rows.map(r => {
      const p = partOf.get(r.id)!, c = p.policyAssignment.case, e = last.get(r.id), said = e && payload(e);
      const decision: Decision | null = r.decided && e && said
        ? { kind: e.kind, who: name(e.actorUserId), toName: name(text(said.to)), text: text(said.text) ?? text(said.reason), day: text(said.day), actualDate: text(said.actualDate), proposedDate: text(said.proposedDate) } : null;
      return {
        selectionId: r.id, caseId: r.caseId, componentName: p.component.name, policyName: p.policyAssignment.caseType.name, caseNumber: c.caseNumber,
        companyName: c.lead.company, clientName: [c.lead.firstName, c.lead.lastName].filter(Boolean).join(' '),
        inProcess: r.inProcess, state: r.state, processStatus: r.processStatus,
        assignee: r.assignedTo && r.inProcess ? { id: r.assignedTo, name: name(r.assignedTo), silentSince: r.passedOver.includes(r.assignedTo) || r.hold?.passedOver.includes(r.assignedTo) ? toKey(indiaDay(r.assignedAt ?? r.createdAt)) : null } : null,
        deadline: r.actualDate ? { actualDate: toKey(r.actualDate), proposedDate: r.proposedDate && toKey(r.proposedDate), version: r.version! } : null,
        noRoomReason: p.deadlines[0]?.noRoomReason ?? null,
        holder: viewOf(r, s, names, { userId: ctx.userId, viewAll: true }, now) as HoldView | null,
        received: r.received, total: r.total, closedDay: r.closedDay, yearConfirmed: !r.actualDate || s.years.has(r.actualDate.getUTCFullYear()),
        decided: r.decided, decision,
      };
    });
  }

  /** Only with every line decided, only by whose turn it is, and only for the list that person has really seen. */
  async close(ctx: TenantContext, body: Record<string, unknown>, now = new Date()) {
    const day = readDay(body.day, 'day', 'Send the day of the list.'), { total } = body;
    if (typeof total !== 'number' || !Number.isInteger(total)) throw new ValidationError('total must be a whole number.');
    await this.prisma.$transaction(async tx => {
      // Every act on a component holds this row FOR SHARE, so none can slip in while the lines are counted.
      await tx.$queryRaw`SELECT 1 FROM "TenantSettings" WHERE "tenantId" = ${ctx.tenantId}::uuid FOR UPDATE`;
      const t = await this.today(tx, ctx.tenantId, now), lines = t.lines.filter(l => l.onList), { tenantId } = ctx;
      if (!this.closing(t.standIns, now).may.includes(ctx.userId)) throw new AuthorizationError();
      if (day.getTime() !== t.day.getTime() || lines.length !== total) throw new ConflictError();
      if (!t.complete) throw new BusinessRuleViolationError('This list may be incomplete, so it cannot be closed. Load the page again.');
      if (lines.some(l => !l.decided)) throw new BusinessRuleViolationError('Some lines still need a decision.');
      const data = { closedBy: ctx.userId, closedAt: now, lines: total };
      await tx.deadlineDayCheck.upsert({ where: { tenantId_day: { tenantId, day } }, create: { tenantId, day, ...data }, update: data });
      await this.audit.appendInTx(tx, { tenantId, actorUserId: ctx.userId, eventType: 'DEADLINE_LIST_CLOSED', entityType: 'TenantSettings', entityId: tenantId, operation: 'UPDATE', payload: { day: toKey(day), lines: total } });
    }, { timeout: 20000 });
    return this.list(ctx, { list: 'decide', page: 1, documentation: true }, now);
  }
}

export type Nearest = { componentName: string; state: DeadlineState; actualDate: string | null; proposedDate: string | null; more: number };
/** For the queue: the open component of each case that comes first, one question for the whole page of cases. */
export async function nearestDates(db: PrismaClient, tenantId: string, caseIds: string[], s: StandIns, now = new Date()): Promise<Map<string, Nearest>> {
  if (!caseIds.length) return new Map();
  const today = indiaDay(now);
  const rows = await db.docCasePolicyComponent.findMany({
    where: {
      tenantId, caseId: { in: caseIds }, deletedAt: null, processStatus: { not: 'COMPLETED' }, stoppedAt: null,
      policyAssignment: { deletedAt: null, case: { status: { notIn: ['CLOSED', 'CANCELLED', 'CLOSED_NO_DOCS'] }, processHandoffState: { not: 'COMPLETED' } } },
    },
    select: { caseId: true, component: { select: { name: true } }, deadlines: { where: { closedAt: null }, select: { actualDate: true, proposedDate: true } } },
  });
  const of = new Map<string, { name: string; actual: Date | null; proposed: Date | null; state: DeadlineState }[]>();
  for (const r of rows) {
    const actual = r.deadlines[0]?.actualDate ?? null, proposed = r.deadlines[0]?.proposedDate ?? null;
    of.set(r.caseId, [...(of.get(r.caseId) ?? []), { name: r.component.name, actual, proposed, state: deadlineState(actual, proposed, today, s.cal) }]);
  }
  return new Map([...of].map(([id, l]) => {
    const first = l.sort((a, b) => RISK.indexOf(a.state) - RISK.indexOf(b.state) || byDay(a.actual, b.actual))[0]!;
    return [id, { componentName: first.name, state: first.state, actualDate: first.actual && toKey(first.actual), proposedDate: first.proposed && toKey(first.proposed), more: l.length - 1 }];
  }));
}
