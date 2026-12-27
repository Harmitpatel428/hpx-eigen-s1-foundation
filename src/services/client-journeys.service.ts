/**
 * The Overview timetable: which stage each client stood at, and since when, over the last 90 days.
 *
 * Built only from dates the CRM recorded: lead stage activities, case events and the case's own date columns.
 * Two moves leave no date: an import that overwrites a stage, and a case turning Ready (or back to Active).
 * Such a step is sent as `undated`: the client stood there by that time, and nobody recorded since when.
 */
import { DocCaseStatus, LeadStage, Prisma, PrismaClient, ProcessHandoffState } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { DEAL_WINDOW_DAYS, dealWhere, wonAt } from '../utils/deal.helper';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { handedToProcessWhere, processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';
import { caseFacts, EVENTS, leadFacts, LIFECYCLE, type Case, type CaseEvent, type Lead, type Move } from './client-facts';
import { atProcess, lineAccess, nameOf, overdueClients, PERSON, placeClients } from './client-line.service';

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

const IN_DOCUMENTATION = new Set(['INCOMING', 'ACTIVE', 'DOCUMENTATION_READY']);
/** The handover between the two: both departments list these cases. */
const AT_THE_CROSSING = new Set(['PENDING_PROCESS_REVIEW', 'RETURNED_TO_DOCUMENTATION']);
const IN_PROCESS = new Set(['TRANSFERRED_TO_PROCESS', 'COMPLETED']);

/** Nobody waits here: the journey is over, or out of the caller's sight. */
const ENDS = ['WON', 'WITH_PROCESS', 'LEFT', 'COMPLETED', 'CLOSED', 'DISQUALIFIED'];

/** Where the case stands now, in station terms. RETURNED: back in Sales. */
export const standing = (c: Case) =>
  c.closedAt || c.status === DocCaseStatus.CLOSED || c.status === DocCaseStatus.CANCELLED || c.status === DocCaseStatus.CLOSED_NO_DOCS ? 'CLOSED'
    : c.status === DocCaseStatus.TRANSFERRED_TO_PROCESS && c.processHandoffState === ProcessHandoffState.COMPLETED ? 'COMPLETED' : c.status;

/** The case's moves: its events, plus the date columns of cases older than the events. */
export function caseMoves(c: Case, events: CaseEvent[]): Move[] {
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

function pathOf(s: Seen, stageMoves: Move[], events: CaseEvent[], sees: Record<string, boolean>, now: Date): Step[] {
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

/** In progress, or opened, finished or sent back to Sales inside the window. */
const isCurrent = (c: Case, since: Date) => IN_DOCUMENTATION.has(c.status) || AT_THE_CROSSING.has(c.status)
  || (c.status === DocCaseStatus.TRANSFERRED_TO_PROCESS && c.processHandoffState !== ProcessHandoffState.COMPLETED)
  || [c.createdAt, c.acceptedAt, c.processCompletedAt, c.closedAt, c.returnedAt].some(d => d && d >= since);

export async function clientJourneys(prisma: PrismaClient, user: AuthenticatedRequest['user'], now = new Date()) {
  const { sees, docUser, processUser, leadScope, seesValue } = lineAccess(user);
  const { tenantId } = user;
  const since = new Date(now.getTime() - DEAL_WINDOW_DAYS * DAY);

  // Who may be seen is decided by the departments' own rules; null: everyone in the firm.
  const owner = sees.Sales ? await leadOwnerFilter({ ...user, scope: leadScope.scope }, prisma) : {};
  const scope: Prisma.LeadWhereInput = { tenantId, deletedAt: null, ...owner };
  const ids = async (rows: Promise<{ id: string }[]>) => (await rows).map(r => r.id);
  const leadsOf = (where: Prisma.LeadWhereInput) => ids(prisma.lead.findMany({ where, select: { id: true } }));
  const casesOf = (rule: Prisma.DocCaseWhereInput[]) => ids(prisma.docCase.findMany({ where: { tenantId, deletedAt: null, AND: rule }, select: { id: true } }));
  const everyLead = sees.Sales && Object.keys(owner).length === 0;
  const visible = Promise.all([
    !sees.Sales ? [] : everyLead ? null : leadsOf(scope),
    !sees.Documentation ? [] : docUser ? casesOf([docCaseVisibilityWhere(docUser)]) : null,
    sees.Process ? casesOf([processCaseVisibilityWhere(processUser), handedToProcessWhere]) : [],
  ]);
  const wholeFirm = everyLead || (sees.Documentation && !docUser) || (sees.Process && !processUser);
  const [[, myDocs, myProcess], openIds, lostIds, overdue, leads, cases] = await Promise.all([
    visible,
    sees.Sales ? leadsOf({ ...scope, AND: [dealWhere(tenantId, 'open', now)] }) : [],
    sees.Sales ? leadsOf({ ...scope, AND: [dealWhere(tenantId, 'lost', now)] }) : [],
    overdueClients(prisma, user),
    !sees.Sales ? [] : everyLead ? leadFacts(prisma, tenantId, null) : visible.then(([mine]) => leadFacts(prisma, tenantId, mine)),
    wholeFirm ? caseFacts(prisma, tenantId, null) : visible.then(([l, d, p]) => caseFacts(prisma, tenantId, { cases: [...d!, ...p], leads: l! })),
  ]);
  const isOpen = new Set(openIds), isLost = new Set(lostIds), inDocs = myDocs && new Set(myDocs), inProcess = new Set(myProcess);
  const current = cases.filter(c => isCurrent(c.case, since)), caseOf = new Map(cases.map(c => [c.case.leadId, c.case])), hasCurrent = new Set(current.map(c => c.case.leadId));
  const docCases = current.filter(c => !inDocs || inDocs.has(c.case.id)), processCases = current.filter(c => inProcess.has(c.case.id));

  const seen = new Map<string, Seen>();
  for (const { lead } of leads) if (isOpen.has(lead.id) || isLost.has(lead.id) || hasCurrent.has(lead.id)) seen.set(lead.id, { lead, case: caseOf.get(lead.id), sales: true, docs: false, process: false });
  const add = (c: { case: Case; lead: Lead }, dept: 'docs' | 'process') => {
    const s = seen.get(c.lead.id) ?? { lead: c.lead, sales: false, docs: false, process: false };
    seen.set(c.lead.id, { ...s, case: c.case, [dept]: true });
  };
  docCases.forEach(c => add(c, 'docs'));
  processCases.forEach(c => add(c, 'process'));

  const movesOf = new Map(leads.map(l => [l.lead.id, l.moves])), eventsOf = new Map(current.map(c => [c.case.id, c.events]));
  // Too many to name: only the clients marked on the line above keep theirs.
  let named: Set<string> | null = null;
  if (seen.size > MAX_NAMED) {
    const { marks } = await placeClients({
      leads: leads.map(l => l.lead).filter(l => isOpen.has(l.id)), overdue,
      docCases: docCases.map(c => c.case).filter(c => IN_DOCUMENTATION.has(c.status) || AT_THE_CROSSING.has(c.status)),
      processCases: processCases.map(c => c.case).filter(atProcess),
    }, () => new Map(leads.map(l => [l.lead.id, l.lead.stage])), now);
    named = new Set([...marks].map(c => c.id));
  }
  // `deletedAt: {}`: also the name of a client whose lead was deleted while the case goes on.
  const people = await prisma.lead.findMany({ where: { tenantId, id: { in: [...(named ?? seen.keys())] }, deletedAt: {} }, select: PERSON });
  const personOf = new Map(people.map(p => [p.id, p]));

  const journeys: Journey[] = [];
  for (const [id, s] of seen) {
    const full = pathOf(s, movesOf.get(id) ?? [], s.case ? eventsOf.get(s.case.id) ?? [] : [], sees, now);
    if (full.length === 0) continue;
    const ago = (d: Date) => Math.round(((now.getTime() - d.getTime()) / DAY) * 10) / 10;
    const winDay = s.sales && s.case ? wonAt(s.case) : null, won = winDay && winDay >= since ? ago(winDay) : undefined;
    // What came before the window is one step: where the client stood when it began. Won journeys keep their start.
    const first = won === undefined ? Math.max(0, full.filter(p => p[0] >= DEAL_WINDOW_DAYS).length - 1) : 0;
    const path = full.slice(first);
    if (path.length === 1 && path[0][0] > DEAL_WINDOW_DAYS && ENDS.includes(path[0][1])) continue; // over before the window began
    const last = path.at(-1)![1], open = s.sales && (last in LeadStage) && last !== LeadStage.DISQUALIFIED && last !== LeadStage.CONVERTED;
    journeys.push({
      ...((!named || named.has(id)) && { id, name: nameOf(personOf.get(id)!, s.case?.caseNumber), ...((s.docs || s.process) && { caseId: s.case!.id }) }),
      ...(s.docs && s.case!.caseNumber && { caseNumber: s.case!.caseNumber }),
      ...(open && seesValue && s.lead.value !== 0 && { value: s.lead.value }),
      ...(s.sales && { created: ago(s.lead.createdAt) }),
      ...(won !== undefined && { won }), ...(isLost.has(id) && { lost: 1 as const }),
      path,
    });
  }
  return { now, days: DEAL_WINDOW_DAYS, named: named ? journeys.filter(j => j.id).length : null, journeys };
}
