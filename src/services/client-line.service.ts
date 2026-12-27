/**
 * The Overview line: every client in progress, once, at the department and stage holding it now.
 *
 * A client is a lead; its case is the same client further along. It crosses into a department when that
 * department accepts it, so the counts equal the Overview figures (Active deals, the Documentation cards,
 * Process "In progress"). Scopes and overdue lists are the departments' own, never a second copy.
 */
import { DocCaseStatus, LeadActivityState, LeadStage, Prisma, PrismaClient, ProcessHandoffState } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { AuthorizationError } from '../types/exceptions';
import { dealWhere } from '../utils/deal.helper';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';
import { dayBounds } from '../utils/follow-up.helper';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { handedToProcessWhere, processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';
import { casesNow } from './client-facts';
import { DocActivitiesService } from './doc-activities.service';
import { LeadActivitiesService, type ActivityScopeContext } from './lead-activities.service';
import { ProcessActivitiesService } from './process-activities.service';

export type LineDept = 'Sales' | 'Documentation' | 'Process';

/** Left to right along the line. QUALIFIED is last in Sales: only a qualified lead can be handed over. */
const STAGES: Record<LineDept, string[]> = {
  Sales: ['NEW', 'CONTACTED', 'CALL_NOT_RECEIVED', 'CALL_BACK_REQUESTED', 'FOLLOW_UP', 'INTERESTED', 'OTHER', 'QUALIFIED', 'CONVERTED', 'DISQUALIFIED'],
  Documentation: ['INCOMING', 'RETURNED_TO_DOCUMENTATION', 'ACTIVE', 'DOCUMENTATION_READY', 'PENDING_PROCESS_REVIEW'],
  Process: ['PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS'],
};
const DEPTS = Object.keys(STAGES) as LineDept[];

/** More clients than this: the longest-overdue ones stay marks, the rest are counted by stage. */
const MAX_MARKS = 150;
const ALL_ROWS = 10_000;

interface Next { subject: string; due: Date; dateOnly: boolean }
/** `value`: the open deal's expected value; 0 when none is entered, it is not an open deal, or the caller may not see sales figures. */
interface Client { id: string; name: string; dept: LineDept; stage: string | null; caseId: string | null; late: number; next: Next | null; value: number }

/** Where a client stands and how long it waits: all that is needed to place everyone. Names follow only for those shown. */
type Place = Omit<Client, 'name' | 'next'> & { arrived: number };
/** With Process: waiting for it to accept, or being worked on. */
export const atProcess = (c: { status: DocCaseStatus; processHandoffState: ProcessHandoffState }) =>
  c.status === DocCaseStatus.PENDING_PROCESS_REVIEW || (c.status === DocCaseStatus.TRANSFERRED_TO_PROCESS && c.processHandoffState !== ProcessHandoffState.COMPLETED);
interface CaseNow { id: string; leadId: string; status: DocCaseStatus; createdAt: Date; acceptedAt: Date | null; transferredAt: Date | null; processAcceptedAt: Date | null }

export type Person = { id: string; company: string | null; firstName: string | null; lastName: string | null };
export const PERSON = { id: true, company: true, firstName: true, lastName: true } as const;
export const nameOf = (p: Person, fallback?: string | null) =>
  p.company?.trim() || [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || fallback || 'Unnamed client';

const firstPending = {
  where: { state: 'PENDING' as const, deletedAt: null, scheduledAt: { not: null } },
  orderBy: { scheduledAt: 'asc' as const }, take: 1, select: { subject: true, scheduledAt: true },
};
const CASE_NOW = { id: true, leadId: true, status: true, createdAt: true, acceptedAt: true, transferredAt: true, processAcceptedAt: true } as const;

/** Whole Indian calendar days between a due date and now. */
const daysLate = (due: Date, now: Date) => Math.max(1, Math.ceil((dayBounds(now).todayStart.getTime() - due.getTime()) / 86_400_000));

/** Which departments the caller sees, and how much of each. 403 with none. The journeys use the same answer. */
export function lineAccess(user: AuthenticatedRequest['user']) {
  const decision = (slug: string) => {
    const v = user.permissions[slug] as string | { allowed: boolean; effectiveScope: string } | undefined;
    return typeof v === 'string' ? v : v?.allowed ? v.effectiveScope : undefined;
  };
  const sees: Record<LineDept, boolean> = { Sales: !!decision('lead:view'), Documentation: !!decision('doc:view'), Process: !!decision('process:view') };
  if (!DEPTS.some(d => sees[d])) throw new AuthorizationError();
  return {
    sees,
    docUser: decision('doc:case:view-all') ? undefined : user.userId,
    processUser: decision('process:case:view-all') ? undefined : user.userId,
    leadScope: { scope: (decision('lead:view') ?? 'OWN') as ActivityScopeContext['scope'], teamId: user.teamId ?? null, departmentId: user.departmentId ?? null },
    seesValue: !!decision('opportunity:view'), // what the pipeline figures themselves need
  };
}

/** What each department still owes its clients: one row a client and list, with the date of the oldest. */
export async function overdueClients(prisma: PrismaClient, user: AuthenticatedRequest['user']) {
  const { sees, docUser, processUser, leadScope } = lineAccess(user), ctx = { tenantId: user.tenantId, userId: user.userId };
  const [sales, docs, process] = await Promise.all([
    sees.Sales ? new LeadActivitiesService(prisma).overdueSince(ctx, leadScope) : [],
    sees.Documentation ? new DocActivitiesService(prisma).overdueSince(ctx, docUser) : [],
    sees.Process ? new ProcessActivitiesService(prisma).overdueSince(ctx, processUser) : [],
  ]);
  return [
    ...sales.map(o => ({ ...o, dept: 'Sales' as LineDept, caseId: null as string | null })),
    ...docs.map(o => ({ ...o, dept: 'Documentation' as LineDept })),
    ...process.map(o => ({ ...o, dept: 'Process' as LineDept })),
  ].sort((a, b) => a.since.getTime() - b.since.getTime()); // stable: Sales before Documentation before Process on equal dates
}

/** For the account menu: how long the Overdue and the Today list of each department is, for this person. */
export async function followUpsDue(prisma: PrismaClient, user: AuthenticatedRequest['user']) {
  const { sees, docUser, processUser, leadScope } = lineAccess(user), ctx = { tenantId: user.tenantId, userId: user.userId };
  const total = (dept: LineDept, filter: 'OVERDUE' | 'DUE_TODAY') => (
    dept === 'Sales' ? new LeadActivitiesService(prisma).total(ctx, filter, leadScope)
      : dept === 'Documentation' ? new DocActivitiesService(prisma).total(ctx, docUser, filter)
        : new ProcessActivitiesService(prisma).total(ctx, processUser, filter)
  );
  return Promise.all(DEPTS.filter(d => sees[d]).map(async department => {
    const [late, today] = await Promise.all([total(department, 'OVERDUE'), total(department, 'DUE_TODAY')]);
    return { department, late, today };
  }));
}

const rank = (c: { dept: LineDept; stage: string | null }) => DEPTS.indexOf(c.dept) * 100 + (c.stage ? STAGES[c.dept].indexOf(c.stage) : 99);

/** Everyone in progress in the order of the line, and who is a mark on it. `stageOf`: the stage of a lead that is no open deal but still owed something. */
export async function placeClients(
  rows: { leads: { id: string; stage: LeadStage; createdAt: Date; value: number }[]; docCases: CaseNow[]; processCases: CaseNow[]; overdue: Awaited<ReturnType<typeof overdueClients>> },
  stageOf: (leadIds: string[]) => Promise<Map<string, string>> | Map<string, string>, now: Date,
) {
  const clients = new Map<string, Place>();
  for (const l of rows.leads) clients.set(l.id, { id: l.id, dept: 'Sales', stage: l.stage, caseId: null, late: 0, value: l.value, arrived: l.createdAt.getTime() });
  for (const c of rows.docCases) {
    // Handed over but not accepted yet: still an open deal in Sales, for those who can see it there.
    if (c.status === DocCaseStatus.INCOMING && clients.has(c.leadId)) continue;
    clients.set(c.leadId, { id: c.leadId, dept: 'Documentation', stage: c.status, caseId: c.id, late: 0, value: 0, arrived: (c.acceptedAt ?? c.createdAt).getTime() });
  }
  for (const c of rows.processCases) {
    // Waiting for Process to accept: still with Documentation, for those who can see it there.
    if (c.status === DocCaseStatus.PENDING_PROCESS_REVIEW && clients.get(c.leadId)?.dept === 'Documentation') continue;
    clients.set(c.leadId, { id: c.leadId, dept: 'Process', stage: c.status, caseId: c.id, late: 0, value: 0, arrived: (c.processAcceptedAt ?? c.transferredAt ?? c.createdAt).getTime() });
  }

  const others = rows.overdue.filter(o => !clients.has(o.leadId)), stages = await stageOf(others.filter(o => o.dept === 'Sales').map(o => o.leadId));
  for (const o of others) {
    if (!clients.has(o.leadId)) clients.set(o.leadId, { id: o.leadId, dept: o.dept, stage: o.dept === 'Sales' ? stages.get(o.leadId) ?? null : null, caseId: o.caseId, late: 0, value: 0, arrived: 0 });
  }
  for (const o of rows.overdue) { const c = clients.get(o.leadId)!; c.late = Math.max(c.late, daysLate(o.since, now)); }

  const ordered = [...clients.values()].sort((a, b) => rank(a) - rank(b) || a.arrived - b.arrived || (a.id < b.id ? -1 : 1));
  const late = ordered.filter(c => c.late > 0);
  return { ordered, late, marks: ordered.length <= MAX_MARKS ? new Set(ordered) : new Set([...late].sort((a, b) => b.late - a.late).slice(0, MAX_MARKS)) };
}

export async function clientLine(prisma: PrismaClient, user: AuthenticatedRequest['user'], now = new Date()) {
  const { sees, docUser, processUser, leadScope, seesValue } = lineAccess(user);
  const { tenantId, userId } = user;
  const ctx = { tenantId, userId };

  /** The oldest rows of the departments' own Overdue lists, oldest first; `of`: of these clients only. */
  const overdueRows = async (rows: number, of?: string[]) => {
    const [sales, docs, process] = await Promise.all([
      sees.Sales ? new LeadActivitiesService(prisma).listGlobal(ctx, 'OVERDUE', 1, rows, leadScope, undefined, undefined, undefined, of) : null,
      sees.Documentation ? new DocActivitiesService(prisma).listGlobal(ctx, docUser, 'OVERDUE', 1, rows, of) : null,
      sees.Process ? new ProcessActivitiesService(prisma).listGlobal(ctx, processUser, 'OVERDUE', 1, rows, of) : null,
    ]);
    const caseItem = (dept: LineDept, a: { id: string; subject: string; scheduledAt: Date | null; case: { id: string; caseNumber: string | null; lead: Person } }) => ({
      id: a.id as string | null, dept, clientId: a.case.lead.id, caseId: a.case.id as string | null, subject: a.subject, due: a.scheduledAt!, dateOnly: dept !== 'Process',
      daysLate: daysLate(a.scheduledAt!, now), needsDate: false, name: nameOf(a.case.lead, a.case.caseNumber),
    });
    const items = [
      ...(sales?.data ?? []).map((a: any) => ({
        // A follow-up row stays overdue until the lead has a new date; without an open task there is nothing to complete.
        id: (a.kind === 'FOLLOW_UP' && !a.openTask ? null : a.id) as string | null, dept: 'Sales' as LineDept, clientId: a.leadId as string, caseId: null as string | null,
        subject: a.subject as string, due: a.scheduledAt as Date, dateOnly: true, daysLate: daysLate(a.scheduledAt, now), needsDate: a.kind === 'FOLLOW_UP', name: nameOf(a.lead as Person),
      })),
      ...(docs?.data ?? []).map(a => caseItem('Documentation', a)),
      ...(process?.data ?? []).map(a => caseItem('Process', a)),
    ].sort((a, b) => a.due.getTime() - b.due.getTime() || (a.clientId < b.clientId ? -1 : 1)); // equal waits keep their order between loads
    return { items, total: (sales?.total ?? 0) + (docs?.total ?? 0) + (process?.total ?? 0) };
  };

  const inSales: Prisma.LeadWhereInput | false = sees.Sales && { tenantId, deletedAt: null, ...(await leadOwnerFilter({ ...user, scope: leadScope.scope }, prisma)), AND: [dealWhere(tenantId, 'open', now)] };
  const inDocs: Prisma.DocCaseWhereInput | false = sees.Documentation && { tenantId, deletedAt: null, status: { in: STAGES.Documentation as DocCaseStatus[] }, AND: [docCaseVisibilityWhere(docUser)] };
  const inProcess: Prisma.DocCaseWhereInput | false = sees.Process && {
    tenantId, deletedAt: null, AND: [processCaseVisibilityWhere(processUser), handedToProcessWhere],
    OR: [{ status: DocCaseStatus.PENDING_PROCESS_REVIEW }, { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: { not: ProcessHandoffState.COMPLETED } }],
  };
  /** Whoever sees every case takes them from one text; everyone else gets the few that are theirs. */
  const everyCase = sees.Documentation && !docUser && !(sees.Process && processUser);
  const [leads, docRows, processRows, cases, overdueOf, overdue] = await Promise.all([
    inSales ? prisma.lead.findMany({ where: inSales, select: { id: true, stage: true, createdAt: true, expectedValue: true } }) : [],
    inDocs && !everyCase ? prisma.docCase.findMany({ where: inDocs, select: CASE_NOW }) : [],
    inProcess && !everyCase ? prisma.docCase.findMany({ where: inProcess, select: CASE_NOW }) : [],
    everyCase ? casesNow(prisma, tenantId, [...STAGES.Documentation, ...STAGES.Process]) : [],
    overdueClients(prisma, user),
    overdueRows(MAX_MARKS),
  ]);
  const docCases = everyCase ? cases.filter(c => STAGES.Documentation.includes(c.status)) : docRows;
  const processCases = everyCase && inProcess ? cases.filter(atProcess) : processRows;
  const stageOf = async (ids: string[]) => new Map<string, string>(ids.length ? (await prisma.lead.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, stage: true } })).map(l => [l.id, l.stage]) : []);
  const { ordered, late, marks } = await placeClients({ leads: leads.map(l => ({ ...l, value: seesValue ? l.expectedValue.toNumber() : 0 })), docCases, processCases, overdue: overdueOf }, stageOf, now);

  const groups = new Map<number, { dept: LineDept; stage: string | null; at: number; count: number; late: number; weight: number; value: number }>();
  for (const c of ordered) {
    if (marks.has(c)) continue;
    // `at`: how many marks stand before the group, which follows the marks of its own stage.
    const g = groups.get(rank(c)) ?? { dept: c.dept, stage: c.stage, at: [...marks].filter(m => rank(m) <= rank(c)).length, count: 0, late: 0, weight: 0, value: 0 };
    g.count++;
    g.value += c.value;
    if (c.late) { g.late++; g.weight += Math.log(1 + c.late); }
    groups.set(rank(c), g);
  }

  /** Whoever is planned first: when nothing is overdue, that client leads the page. */
  const plannedFirst = async () => {
    const pending = { ...firstPending.where, tenantId };
    const [followUps, tasks, docTasks, processTasks] = await Promise.all([
      inSales ? prisma.lead.findMany({ where: { ...inSales, followUpDate: { not: null } }, select: { id: true, followUpDate: true } }) : [],
      inSales ? prisma.leadActivity.groupBy({ by: ['leadId'], where: { ...pending, lead: inSales }, _min: { scheduledAt: true } }) : [],
      inDocs ? prisma.docActivity.groupBy({ by: ['caseId'], where: { ...pending, case: inDocs }, _min: { scheduledAt: true } }) : [],
      inProcess ? prisma.processActivity.groupBy({ by: ['caseId'], where: { ...pending, case: inProcess }, _min: { scheduledAt: true } }) : [],
    ]);
    const day = (d: Date | null) => d!.getTime();
    const due: Record<LineDept, Map<string | null, number>> = {
      Sales: new Map(followUps.map(l => [l.id, day(l.followUpDate)])),
      Documentation: new Map(docTasks.map(a => [a.caseId, day(a._min.scheduledAt)])), Process: new Map(processTasks.map(a => [a.caseId, day(a._min.scheduledAt)])),
    };
    for (const t of tasks) due.Sales.set(t.leadId, Math.min(day(t._min.scheduledAt), due.Sales.get(t.leadId) ?? Infinity));
    const dueOf = (c: Place) => due[c.dept].get(c.dept === 'Sales' ? c.id : c.caseId) ?? Infinity;
    return ordered.reduce<Place | undefined>((first, c) => (dueOf(c) < (first ? dueOf(first) : Infinity) ? c : first), undefined);
  };
  const first = overdue.total ? undefined : await plannedFirst();

  // Names and next steps, for those shown. An overdue client waits for its oldest row.
  const shown = ordered.filter(c => marks.has(c) || c === first), fromSales = shown.filter(c => c.dept === 'Sales'), withCase = shown.filter(c => c.caseId);
  const lateOnes = shown.filter(c => c.late).map(c => c.id);
  const [waiting, salesRows, caseRows] = await Promise.all([
    lateOnes.length ? overdueRows(ALL_ROWS, lateOnes) : { items: [] },
    fromSales.length ? prisma.lead.findMany({
      where: { tenantId, id: { in: fromSales.map(c => c.id) } },
      select: { ...PERSON, followUpDate: true, leadActivities: { ...firstPending, where: { ...firstPending.where, state: LeadActivityState.PENDING } } },
    }) : [],
    withCase.length ? prisma.docCase.findMany({
      where: { tenantId, id: { in: withCase.map(c => c.caseId!) } }, select: { leadId: true, caseNumber: true, lead: { select: PERSON }, docActivities: firstPending, processActivities: firstPending },
    }) : [],
  ]);
  const next = (dateOnly: boolean, a?: { subject: string; scheduledAt: Date | null }): Next | null => a?.scheduledAt ? { subject: a.subject, due: a.scheduledAt, dateOnly } : null;
  const waitsFor = new Map<string, (typeof overdue.items)[number]>();
  for (const o of waiting.items) if (!waitsFor.has(o.clientId)) waitsFor.set(o.clientId, o);
  const leadRow = new Map(salesRows.map(l => [l.id, l])), caseRow = new Map(caseRows.map(c => [c.leadId, c]));
  const open = ({ arrived: _arrived, ...c }: Place): Client => {
    const o = c.late ? waitsFor.get(c.id) : undefined, l = c.dept === 'Sales' ? leadRow.get(c.id) : undefined, file = caseRow.get(c.id);
    const task = l ? next(true, l.leadActivities[0]) : c.dept === 'Process' ? next(false, file?.processActivities[0]) : next(true, file?.docActivities[0]);
    const planned = l?.followUpDate && (!task || l.followUpDate < task.due) ? { subject: 'Follow-up', due: l.followUpDate, dateOnly: true } : task;
    return {
      id: c.id, name: l ? nameOf(l) : file ? nameOf(file.lead, file.caseNumber) : o?.name ?? 'Unnamed client', dept: c.dept, stage: c.stage, caseId: c.caseId, late: c.late,
      next: o ? { subject: o.subject, due: o.due, dateOnly: o.dateOnly } : planned, value: c.value,
    };
  };
  return {
    departments: DEPTS.filter(d => sees[d]),
    total: ordered.length,
    late: late.length,
    /** How much of the pipeline value is with overdue clients. */
    valueLate: late.reduce((sum, c) => sum + c.value, 0),
    clients: ordered.filter(c => marks.has(c)).map(open),
    groups: [...groups.values()],
    /** Null when something is overdue, or nobody has a next step. */
    nextUp: first ? open(first) : null,
    overdue: { total: overdue.total, items: overdue.items.slice(0, MAX_MARKS) },
  };
}
