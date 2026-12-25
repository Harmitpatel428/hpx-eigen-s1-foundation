/**
 * The Overview timetable: which stage each client stood at, and since when, over the last 90 days.
 *
 * Built only from dates the CRM recorded: lead stage activities, case events and the case's own date columns.
 * Two moves leave no date: an import that overwrites a stage, and a case turning Ready (or back to Active).
 * Such a step is sent as `undated`: the client stood there by that time, and nobody recorded since when.
 */
import { DocCaseStatus, DocEventType, HandoffState, LeadActivityType, LeadStage, Prisma, PrismaClient, ProcessHandoffState } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { DEAL_WINDOW_DAYS, dealWhere } from '../utils/deal.helper';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { handedToProcessWhere, processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';
import { clientLine, lineAccess, nameOf, PERSON, type Person } from './client-line.service';

const DAY = 86_400_000;
/** More journeys than this: only the clients marked on the line above keep their name, the rest are drawn without one. */
const MAX_NAMED = 200;

/**
 * [days ago, station] or [days ago, station, 1] when the move has no recorded date. A station is a lead stage, a case status,
 * or: COMPLETED, CLOSED, and where the client moves to a department the caller cannot see: WON or WITH_PROCESS onwards, LEFT back.
 */
type Step = [number, string] | [number, string, 1];
export interface Journey {
  id?: string; name?: string; caseId?: string; caseNumber?: string;
  value?: number;
  /** Days ago. `won` and `lost` count towards the 90-day win rate. */
  created?: number; won?: number; lost?: 1;
  path: Step[];
}

const EVENTS = {
  HANDOFF_CREATED: 'INCOMING', HANDOFF_RESENT: 'INCOMING', HANDOFF_ACCEPTED: 'ACTIVE', CASE_RETURNED: 'RETURNED', MANAGER_OVERRIDE: 'DOCUMENTATION_READY',
  PROCESS_REVIEW_REQUESTED: 'PENDING_PROCESS_REVIEW', PROCESS_HANDOFF_ACCEPTED: 'TRANSFERRED_TO_PROCESS', PROCESS_HANDOFF_RETURNED: 'RETURNED_TO_DOCUMENTATION',
  PROCESS_CASE_COMPLETED: 'COMPLETED',
} as const satisfies Partial<Record<DocEventType, string>>;
export const LIFECYCLE = Object.keys(EVENTS) as (keyof typeof EVENTS)[];

export const CASE = {
  id: true, leadId: true, caseNumber: true, status: true, handoffState: true, processHandoffState: true, createdAt: true, handoffAt: true, acceptedAt: true, returnedAt: true,
  transferredAt: true, processAcceptedAt: true, processReturnedAt: true, processCompletedAt: true, closedAt: true, reopenedAt: true,
} as const satisfies Prisma.DocCaseSelect;
type Case = Prisma.DocCaseGetPayload<{ select: typeof CASE }>;
type Lead = Person & { stage: LeadStage; createdAt: Date; expectedValue: Prisma.Decimal };
const LEAD = { ...PERSON, stage: true, createdAt: true, expectedValue: true } as const;

const IN_DOCUMENTATION = new Set(['INCOMING', 'ACTIVE', 'DOCUMENTATION_READY']);
/** The handover between the two: both departments list these cases. */
const AT_THE_CROSSING = new Set(['PENDING_PROCESS_REVIEW', 'RETURNED_TO_DOCUMENTATION']);
const IN_PROCESS = new Set(['TRANSFERRED_TO_PROCESS', 'COMPLETED']);

/** Nobody waits here: the journey is over, or out of the caller's sight. */
const ENDS = ['WON', 'WITH_PROCESS', 'LEFT', 'COMPLETED', 'CLOSED', 'DISQUALIFIED'];

type Move = { at: Date; to: string; from?: string };

/** Where the case stands now, in station terms. RETURNED: back in Sales. */
export const standing = (c: Case) =>
  c.closedAt || c.status === DocCaseStatus.CLOSED || c.status === DocCaseStatus.CANCELLED || c.status === DocCaseStatus.CLOSED_NO_DOCS ? 'CLOSED'
    : c.status === DocCaseStatus.TRANSFERRED_TO_PROCESS && c.processHandoffState === ProcessHandoffState.COMPLETED ? 'COMPLETED' : c.status;

/** The case's moves: its events, plus the date columns of cases older than the events. */
export function caseMoves(c: Case, events: { eventType: DocEventType; createdAt: Date }[]): Move[] {
  const has = new Set(events.map(e => e.eventType));
  const column: [keyof typeof EVENTS, Date | null][] = [
    ['HANDOFF_CREATED', c.handoffAt], ['HANDOFF_ACCEPTED', c.acceptedAt], ['CASE_RETURNED', c.status === DocCaseStatus.RETURNED ? c.returnedAt : null],
    ['PROCESS_REVIEW_REQUESTED', c.transferredAt], ['PROCESS_HANDOFF_ACCEPTED', c.processAcceptedAt], ['PROCESS_HANDOFF_RETURNED', c.processReturnedAt], ['PROCESS_CASE_COMPLETED', c.processCompletedAt],
  ];
  const moves = [
    ...events.map(e => ({ at: e.createdAt, type: e.eventType as keyof typeof EVENTS })),
    ...column.flatMap(([type, at]) => (at && !has.has(type) ? [{ at, type }] : [])),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || LIFECYCLE.indexOf(a.type) - LIFECYCLE.indexOf(b.type)).map(m => ({ at: m.at, to: EVENTS[m.type] as string }));
  // Opened in Documentation directly, without a handover from Sales.
  if (!moves.some(m => m.to === 'INCOMING' || m.to === 'ACTIVE')) moves.unshift({ at: c.createdAt, to: 'ACTIVE' });
  if (c.reopenedAt) moves.push({ at: c.reopenedAt, to: 'INCOMING' }); // reopening leaves no event, and clears the date of the close
  if (c.closedAt) moves.push({ at: c.closedAt, to: 'CLOSED' });
  return moves.sort((a, b) => a.at.getTime() - b.at.getTime());
}

interface Seen { lead: Lead; case?: Case; sales: boolean; docs: boolean; process: boolean }

function pathOf(s: Seen, stageMoves: Move[], events: { eventType: DocEventType; createdAt: Date }[], sees: Record<string, boolean>, now: Date): Step[] {
  const ago = (d: Date) => Math.max(0, Math.round(((now.getTime() - d.getTime()) / DAY) * 10) / 10);
  const stands: { at: Date; to: string; undated?: true }[] = [];
  let stage: string = stageMoves[0]?.from ?? s.lead.stage, at = 'SALES', accepted = false;
  /** Handed over but not accepted, or sent back: still an open deal in Sales. An accepted case that was closed and reopened stays with Documentation. */
  const station = () => at === 'SALES' || at === 'RETURNED' || (at === 'INCOMING' && s.sales && !accepted) ? stage : at;
  const stand = (when: Date, undated?: true) => { if (stands.at(-1)?.to !== station()) stands.push({ at: when, to: station(), undated }); };

  stand(s.lead.createdAt);
  const moves = [...stageMoves.map(m => ({ ...m, sales: true })), ...(s.case ? caseMoves(s.case, events) : []).map(m => ({ ...m, sales: false }))]
    .sort((a, b) => a.at.getTime() - b.at.getTime() || Number(b.sales) - Number(a.sales));
  for (const m of moves) {
    if (m.sales) {
      if ((m as Move).from && (m as Move).from !== stage) { stage = (m as Move).from!; stand(m.at, true); }
      stage = m.to;
    } else {
      at = m.to;
      if (at !== 'INCOMING') accepted = at !== 'RETURNED';
    }
    stand(m.at);
  }
  stage = s.lead.stage;
  at = s.case ? standing(s.case) : 'SALES';
  stand(now, true);

  // Only the departments the caller sees for this client. Past their edge the journey ends.
  const path: Step[] = [];
  for (const p of stands) {
    const [visible, beyond] = p.to === 'CLOSED' ? [s.docs || s.process, null]
      : IN_PROCESS.has(p.to) ? [s.process, s.docs ? 'WITH_PROCESS' : 'WON']
        : AT_THE_CROSSING.has(p.to) ? [s.docs || s.process, 'WON']
          : IN_DOCUMENTATION.has(p.to) ? [s.docs, s.sales ? 'WON' : 'LEFT']
            : [s.sales, 'LEFT'];
    const to = visible ? p.to : beyond;
    if (to && (visible || path.length) && path.at(-1)?.[1] !== to) path.push(p.undated ? [ago(p.at), to, 1] : [ago(p.at), to]);
  }
  return path;
}

export async function clientJourneys(prisma: PrismaClient, user: AuthenticatedRequest['user'], now = new Date()) {
  const { sees, docUser, processUser, leadScope, seesValue } = lineAccess(user);
  const { tenantId } = user;
  const since = new Date(now.getTime() - DEAL_WINDOW_DAYS * DAY);

  /** In progress, or finished or sent back to Sales inside the window. */
  const current: Prisma.DocCaseWhereInput = {
    deletedAt: null,
    OR: [
      { status: { in: [...IN_DOCUMENTATION, ...AT_THE_CROSSING] as DocCaseStatus[] } },
      { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: { not: ProcessHandoffState.COMPLETED } },
      { acceptedAt: { gte: since } }, { processCompletedAt: { gte: since } }, { closedAt: { gte: since } }, { returnedAt: { gte: since } },
    ],
  };
  const lost = dealWhere('lost', now);
  const leadWhere: Prisma.LeadWhereInput = {
    tenantId, deletedAt: null,
    AND: [await leadOwnerFilter({ ...user, scope: leadScope.scope }, prisma), { OR: [dealWhere('open', now), lost, { docCases: { some: current } }] }],
  };
  const [leads, lostIds, docCases, processCases, stageMoves, events] = await Promise.all([
    sees.Sales ? prisma.lead.findMany({ where: leadWhere, select: { ...LEAD, docCases: { where: { deletedAt: null }, select: CASE } } }) : [],
    sees.Sales ? prisma.lead.findMany({ where: { AND: [leadWhere, lost] }, select: { id: true } }) : [],
    sees.Documentation ? prisma.docCase.findMany({ where: { tenantId, AND: [current, docCaseVisibilityWhere(docUser)] }, select: { ...CASE, lead: { select: LEAD } } }) : [],
    sees.Process ? prisma.docCase.findMany({ where: { tenantId, AND: [current, processCaseVisibilityWhere(processUser), handedToProcessWhere] }, select: { ...CASE, lead: { select: LEAD } } }) : [],
    sees.Sales ? prisma.leadActivity.findMany({
      where: { tenantId, type: LeadActivityType.STAGE_CHANGE, deletedAt: null, lead: leadWhere }, orderBy: { createdAt: 'asc' }, select: { leadId: true, createdAt: true, metadata: true },
    }) : [],
    // ponytail: the organisation's current cases, matched to the visible ones below; filter by case id if one passes tens of thousands.
    prisma.docCaseEvent.findMany({ where: { tenantId, eventType: { in: LIFECYCLE }, case: { is: current } }, orderBy: { createdAt: 'asc' }, select: { caseId: true, eventType: true, createdAt: true } }),
  ]);

  const seen = new Map<string, Seen>();
  for (const { docCases: [own], ...lead } of leads) seen.set(lead.id, { lead, case: own, sales: true, docs: false, process: false });
  const add = (c: Case & { lead: Lead }, dept: 'docs' | 'process') => {
    const s = seen.get(c.leadId) ?? { lead: c.lead, sales: false, docs: false, process: false };
    seen.set(c.leadId, { ...s, case: c, [dept]: true });
  };
  docCases.forEach(c => add(c, 'docs'));
  processCases.forEach(c => add(c, 'process'));

  const by = <T>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T[]>(); rows.forEach(r => { const k = key(r), l = m.get(k); if (l) l.push(r); else m.set(k, [r]); }); return m; };
  const movesOf = by(stageMoves, m => m.leadId), eventsOf = by(events, e => e.caseId), isLost = new Set(lostIds.map(l => l.id));
  const named = seen.size > MAX_NAMED ? new Set((await clientLine(prisma, user, now)).clients.map(c => c.id)) : null;

  const journeys: Journey[] = [];
  for (const [id, s] of seen) {
    const moves = (movesOf.get(id) ?? []).map(m => { const { from, to } = m.metadata as { from?: string; to?: string }; return { at: m.createdAt, from, to: to ?? s.lead.stage }; });
    const full = pathOf(s, moves, s.case ? eventsOf.get(s.case.id) ?? [] : [], sees, now);
    if (full.length === 0) continue;
    const ago = (d: Date) => Math.round(((now.getTime() - d.getTime()) / DAY) * 10) / 10;
    const won = s.sales && s.case?.handoffState === HandoffState.ACCEPTED && s.case.acceptedAt && s.case.acceptedAt >= since ? ago(s.case.acceptedAt) : undefined;
    // What came before the window is one step: where the client stood when it began. Won journeys keep their start.
    const first = won === undefined ? Math.max(0, full.filter(p => p[0] >= DEAL_WINDOW_DAYS).length - 1) : 0;
    const path = full.slice(first);
    if (path.length === 1 && path[0][0] > DEAL_WINDOW_DAYS && ENDS.includes(path[0][1])) continue; // over before the window began
    const last = path.at(-1)![1], open = s.sales && (last in LeadStage) && last !== LeadStage.DISQUALIFIED && last !== LeadStage.CONVERTED;
    journeys.push({
      ...((!named || named.has(id)) && { id, name: nameOf(s.lead, s.case?.caseNumber), ...((s.docs || s.process) && { caseId: s.case!.id }) }),
      ...(s.docs && s.case!.caseNumber && { caseNumber: s.case!.caseNumber }),
      ...(open && seesValue && !s.lead.expectedValue.isZero() && { value: s.lead.expectedValue.toNumber() }),
      ...(s.sales && { created: ago(s.lead.createdAt) }),
      ...(won !== undefined && { won }), ...(isLost.has(id) && { lost: 1 as const }),
      path,
    });
  }
  return { now, days: DEAL_WINDOW_DAYS, named: named ? journeys.filter(j => j.id).length : null, journeys };
}
