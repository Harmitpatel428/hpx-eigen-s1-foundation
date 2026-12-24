/**
 * The Overview line: every client in progress, once, at the department and stage holding it now.
 *
 * A client is a lead; its case is the same client further along. It crosses into a department when that
 * department accepts it, so the counts equal the Overview figures (Active deals, the Documentation cards,
 * Process "In progress"). Scopes and overdue lists are the departments' own, never a second copy.
 */
import { DocCaseStatus, LeadActivityState, LeadStage, PrismaClient, ProcessHandoffState } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { AuthorizationError } from '../types/exceptions';
import { dealWhere } from '../utils/deal.helper';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';
import { businessDay } from '../utils/follow-up.helper';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { handedToProcessWhere, processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';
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
// ponytail: reads every overdue row to weigh the line; sum in SQL if one organisation passes a few thousand.
const ALL_ROWS = 10_000;

interface Next { subject: string; due: Date; dateOnly: boolean }
/** `value`: the open deal's expected value; 0 when none is entered, it is not an open deal, or the caller may not see sales figures. */
interface Client { id: string; name: string; dept: LineDept; stage: string | null; caseId: string | null; late: number; next: Next | null; value: number; arrived: number }

export type Person = { id: string; company: string | null; firstName: string | null; lastName: string | null };
export const PERSON = { id: true, company: true, firstName: true, lastName: true } as const;
export const nameOf = (p: Person, fallback?: string | null) =>
  p.company?.trim() || [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || fallback || 'Unnamed client';

const firstPending = {
  where: { state: 'PENDING' as const, deletedAt: null, scheduledAt: { not: null } },
  orderBy: { scheduledAt: 'asc' as const }, take: 1, select: { subject: true, scheduledAt: true },
};
const CASE_SELECT = {
  id: true, caseNumber: true, status: true, createdAt: true, acceptedAt: true, transferredAt: true, processAcceptedAt: true,
  lead: { select: PERSON }, docActivities: firstPending, processActivities: firstPending,
} as const;

/** Whole Indian calendar days between a due date and now. */
const daysLate = (due: Date, now: Date) =>
  Math.max(1, Math.round((Date.parse(businessDay(now)) - Date.parse(businessDay(due))) / 86_400_000));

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

export async function clientLine(prisma: PrismaClient, user: AuthenticatedRequest['user'], now = new Date()) {
  const { sees, docUser, processUser, leadScope, seesValue } = lineAccess(user);
  const { tenantId, userId } = user;
  const ctx = { tenantId, userId };

  const [leads, docCases, processCases, salesLate, docLate, processLate] = await Promise.all([
    sees.Sales ? prisma.lead.findMany({
      where: { tenantId, deletedAt: null, ...(await leadOwnerFilter({ ...user, scope: leadScope.scope }, prisma)), AND: [dealWhere('open', now)] },
      select: { ...PERSON, stage: true, createdAt: true, followUpDate: true, expectedValue: true, leadActivities: { ...firstPending, where: { ...firstPending.where, state: LeadActivityState.PENDING } } },
    }) : [],
    sees.Documentation ? prisma.docCase.findMany({
      where: { tenantId, deletedAt: null, status: { in: STAGES.Documentation as DocCaseStatus[] }, AND: [docCaseVisibilityWhere(docUser)] }, select: CASE_SELECT,
    }) : [],
    sees.Process ? prisma.docCase.findMany({
      where: {
        tenantId, deletedAt: null, AND: [processCaseVisibilityWhere(processUser), handedToProcessWhere],
        OR: [{ status: DocCaseStatus.PENDING_PROCESS_REVIEW }, { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: { not: ProcessHandoffState.COMPLETED } }],
      }, select: CASE_SELECT,
    }) : [],
    sees.Sales ? new LeadActivitiesService(prisma).listGlobal(ctx, 'OVERDUE', 1, ALL_ROWS, leadScope) : null,
    sees.Documentation ? new DocActivitiesService(prisma).listGlobal(ctx, docUser, 'OVERDUE', 1, ALL_ROWS) : null,
    sees.Process ? new ProcessActivitiesService(prisma).listGlobal(ctx, processUser, 'OVERDUE', 1, ALL_ROWS) : null,
  ]);

  const clients = new Map<string, Client>();
  const next = (dateOnly: boolean, a?: { subject: string; scheduledAt: Date | null }): Next | null => a?.scheduledAt ? { subject: a.subject, due: a.scheduledAt, dateOnly } : null;

  for (const l of leads) {
    const task = next(true, l.leadActivities[0]);
    const planned = l.followUpDate && (!task || l.followUpDate < task.due) ? { subject: 'Follow-up', due: l.followUpDate, dateOnly: true } : task;
    clients.set(l.id, { id: l.id, name: nameOf(l), dept: 'Sales', stage: l.stage, caseId: null, late: 0, next: planned, value: seesValue ? l.expectedValue.toNumber() : 0, arrived: l.createdAt.getTime() });
  }
  for (const c of docCases) {
    // Handed over but not accepted yet: still an open deal in Sales, for those who can see it there.
    if (c.status === DocCaseStatus.INCOMING && clients.has(c.lead.id)) continue;
    clients.set(c.lead.id, { id: c.lead.id, name: nameOf(c.lead, c.caseNumber), dept: 'Documentation', stage: c.status, caseId: c.id, late: 0, next: next(true, c.docActivities[0]), value: 0, arrived: (c.acceptedAt ?? c.createdAt).getTime() });
  }
  for (const c of processCases) {
    // Waiting for Process to accept: still with Documentation, for those who can see it there.
    if (c.status === DocCaseStatus.PENDING_PROCESS_REVIEW && clients.get(c.lead.id)?.dept === 'Documentation') continue;
    clients.set(c.lead.id, { id: c.lead.id, name: nameOf(c.lead, c.caseNumber), dept: 'Process', stage: c.status, caseId: c.id, late: 0, next: next(false, c.processActivities[0]), value: 0, arrived: (c.processAcceptedAt ?? c.transferredAt ?? c.createdAt).getTime() });
  }

  const caseItem = (dept: LineDept, a: { id: string; subject: string; scheduledAt: Date | null; case: { id: string; caseNumber: string | null; lead: Person } }) => ({
    id: a.id as string | null, dept, clientId: a.case.lead.id, caseId: a.case.id as string | null, subject: a.subject, due: a.scheduledAt!, dateOnly: dept !== 'Process',
    daysLate: daysLate(a.scheduledAt!, now), needsDate: false, person: a.case.lead, stage: null as string | null, caseNumber: a.case.caseNumber,
  });
  const overdue = [
    ...(salesLate?.data ?? []).map((a: any) => ({
      // A follow-up row stays overdue until the lead has a new date; without an open task there is nothing to complete.
      id: (a.kind === 'FOLLOW_UP' && !a.openTask ? null : a.id) as string | null, dept: 'Sales' as LineDept, clientId: a.leadId as string, caseId: null as string | null,
      subject: a.subject as string, due: a.scheduledAt as Date, dateOnly: true, daysLate: daysLate(a.scheduledAt, now), needsDate: a.kind === 'FOLLOW_UP',
      person: a.lead as Person, stage: a.lead.stage as string | null, caseNumber: null as string | null,
    })),
    ...(docLate?.data ?? []).map(a => caseItem('Documentation', a)),
    ...(processLate?.data ?? []).map(a => caseItem('Process', a)),
  ].sort((a, b) => a.due.getTime() - b.due.getTime() || (a.clientId < b.clientId ? -1 : 1)); // equal waits keep their order between loads

  for (const o of overdue) {
    let c = clients.get(o.clientId);
    if (!c) clients.set(o.clientId, c = { id: o.clientId, name: nameOf(o.person, o.caseNumber), dept: o.dept, stage: o.stage, caseId: o.caseId, late: 0, next: null, value: 0, arrived: 0 });
    if (o.daysLate > c.late) { c.late = o.daysLate; c.next = { subject: o.subject, due: o.due, dateOnly: o.dateOnly }; }
  }

  const rank = (c: { dept: LineDept; stage: string | null }) => DEPTS.indexOf(c.dept) * 100 + (c.stage ? STAGES[c.dept].indexOf(c.stage) : 99);
  const ordered = [...clients.values()].sort((a, b) => rank(a) - rank(b) || a.arrived - b.arrived || (a.id < b.id ? -1 : 1));
  const late = ordered.filter(c => c.late > 0);

  const marks = ordered.length <= MAX_MARKS ? new Set(ordered) : new Set([...late].sort((a, b) => b.late - a.late).slice(0, MAX_MARKS));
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

  const open = ({ arrived: _arrived, ...c }: Client) => c;
  // Nothing overdue: whoever is planned first. Null when nobody has a next step.
  const nextUp = overdue.length ? null : ordered.filter(c => c.next).sort((a, b) => a.next!.due.getTime() - b.next!.due.getTime())[0];
  const shown = overdue.slice(0, MAX_MARKS);
  return {
    departments: DEPTS.filter(d => sees[d]),
    total: ordered.length,
    late: late.length,
    /** How much of the pipeline value is with overdue clients. */
    valueLate: late.reduce((sum, c) => sum + c.value, 0),
    clients: ordered.filter(c => marks.has(c)).map(open),
    groups: [...groups.values()],
    nextUp: nextUp ? open(nextUp) : null,
    overdue: {
      total: (salesLate?.total ?? 0) + (docLate?.total ?? 0) + (processLate?.total ?? 0),
      items: shown.map(({ person, stage: _stage, caseNumber, ...o }) => ({ ...o, name: nameOf(person, caseNumber) })),
    },
  };
}
