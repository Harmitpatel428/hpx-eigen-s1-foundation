import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import { loadPlanningCalendar, parseDateOnly } from './case-calendar.service';
import { PlanningCalendar, toKey } from './case-planning.dates';
import type { TenantContext } from './documentation.service';
import { actualError, proposedError, Safety, suggestProposed } from '../domain/deadline';
import { loadSafety } from './component-holder.service';
import { today as indiaToday } from '../domain/billing';
import { assigneeDisplayName, loadComponentAssignees } from '../utils/policy-assignment-shape';
import { BusinessRuleViolationError, ConflictError, ValidationError } from '../types/exceptions';

/**
 * The two dates of a component and their history. Everything here runs inside the caller's transaction,
 * which holds the lock on the case, so a person, the dates and the history are saved together or not at all.
 */
type Tx = Prisma.TransactionClient;
type Dates = { actualDate: Date; proposedDate: Date | null; source: string; noRoomReason: string | null };
/** No source and no reason: staff can get this answer, and a manager's own words are for the history. */
export type DeadlineView = { actualDate: string; proposedDate: string | null; version: number };
export type HistoryLine = { selectionId: string; round: number; kind: 'GIVEN' | 'DATED' | 'PROPOSED_CHANGED' | 'ACTUAL_CHANGED'; payload: Prisma.InputJsonObject };

const MAX_TEXT = 300;
const MAX_LINES = 500;
const NOT_ON = 'Deadlines are not switched on for this firm.';
const NO_ACTUAL = 'Type the Actual Date.';
const ALONE = 'No room for a Proposed Date. Assign this one by itself.';

const wrong = (field: string, message: string) => new ValidationError(message, { [field]: message });
const dayIn = (v: Date | null) => (v ? toKey(v) : null);
const asJson = (d: Dates) => ({
  actualDate: toKey(d.actualDate), proposedDate: dayIn(d.proposedDate), source: d.source, ...(d.noRoomReason ? { noRoomReason: d.noRoomReason } : {}),
});

export async function deadlinesOn(client: PrismaClient | Tx, tenantId: string): Promise<boolean> {
  const row = await client.tenantSettings.findUnique({ where: { tenantId }, select: { deadlinesSince: true } });
  return !!row?.deadlinesSince;
}

function readDay(v: unknown, field: string, missing: string): Date {
  if (v === undefined || v === null || v === '') throw wrong(field, missing);
  try { return parseDateOnly(typeof v === 'string' && v.length === 10 ? v : null); } catch { throw wrong(field, 'This is not a date.'); }
}
function readText(v: unknown, field: string, missing: string): string {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) throw wrong(field, missing);
  if (text.length > MAX_TEXT) throw wrong(field, `At most ${MAX_TEXT} characters.`);
  return text;
}
function readActual(v: unknown, today: Date): Date {
  const actual = readDay(v, 'actualDate', NO_ACTUAL);
  const error = actualError(actual, today);
  if (error) throw wrong('actualDate', error);
  return actual;
}

/** Our date for this Actual Date: needed when one fits, refused when none does. */
function readProposed(v: unknown, actual: Date, today: Date, cal: PlanningCalendar, safety: Safety, whyNoRoom: () => string): Pick<Dates, 'proposedDate' | 'noRoomReason'> {
  const passed = actual < today;
  if (passed || !suggestProposed(actual, today, cal, safety)) {
    if (v !== null && v !== undefined) throw wrong('proposedDate', passed ? 'The Actual Date has passed, so there is no Proposed Date.' : 'No Proposed Date fits before this Actual Date.');
    return { proposedDate: null, noRoomReason: passed ? null : whyNoRoom() };
  }
  const proposedDate = readDay(v, 'proposedDate', 'Choose a Proposed Date.');
  const error = proposedError(proposedDate, actual, today, cal, safety);
  if (error) throw wrong('proposedDate', error);
  return { proposedDate, noRoomReason: null };
}

function readNew(input: unknown, today: Date, cal: PlanningCalendar, safety: Safety): Dates {
  const v = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const actualDate = readActual(v.actualDate, today);
  const ours = readProposed(v.proposedDate, actualDate, today, cal, safety, () => readText(v.noRoomReason, 'noRoomReason', 'Say why there is no room for a Proposed Date.'));
  return { actualDate, ...ours, source: readText(v.source, 'source', 'Say where you read the Actual Date.') };
}

/**
 * Which of these components get dates with this assignment. Off: none may be sent. On: one that has none
 * needs them, one that has them refuses more (somebody else was first).
 */
export async function datesForAssign(tx: Tx, ctx: TenantContext, selectionIds: string[], sent: Map<string, unknown>, several = false): Promise<{ on: boolean; fresh: Map<string, Dates> }> {
  const fresh = new Map<string, Dates>();
  if (!(await deadlinesOn(tx, ctx.tenantId))) {
    if (sent.size) throw new BusinessRuleViolationError(NOT_ON);
    return { on: false, fresh };
  }
  const dated = new Set((await tx.componentDeadline.findMany({
    where: { tenantId: ctx.tenantId, selectionId: { in: selectionIds }, closedAt: null }, select: { selectionId: true },
  })).map(r => r.selectionId));
  if ([...sent.keys()].some(id => dated.has(id))) throw new ConflictError();

  const undated = [...new Set(selectionIds)].filter(id => !dated.has(id));
  if (!undated.length) return { on: true, fresh };
  const [cal, safety, today] = [await loadPlanningCalendar(tx, ctx.tenantId), await loadSafety(tx, ctx.tenantId), indiaToday()];
  if (!several) return { on: true, fresh: new Map(undated.map(id => [id, readNew(sent.get(id), today, cal, safety)])) };

  const fields: Record<string, string> = {};
  for (const id of undated) {
    try {
      const dates = readNew(sent.get(id), today, cal, safety);
      if (dates.proposedDate) fresh.set(id, dates); else fields[id] = ALONE;
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      fields[id] = e.details && 'fields' in e.details && e.details.fields.noRoomReason ? ALONE : e.message;
    }
  }
  if (Object.keys(fields).length) throw new ValidationError('Some components still need their dates.', fields);
  return { on: true, fresh };
}

export async function addHistory(tx: Tx, ctx: TenantContext, lines: HistoryLine[]): Promise<void> {
  if (lines.length) await tx.componentDeadlineEvent.createMany({ data: lines.map(l => ({ ...l, tenantId: ctx.tenantId, actorUserId: ctx.userId })) });
}

/** After an assignment, firm switched on: the new dates, and one history line for each component that changed. */
export async function saveAssignment(
  tx: Tx, audit: AuditService, ctx: TenantContext, to: string, fresh: Map<string, Dates>,
  changed: { id: string; assignedTo: string | null }[], docCase: { id: string; caseNumber: string | null },
): Promise<void> {
  if (fresh.size) {
    await tx.componentDeadline.createMany({ data: [...fresh].map(([selectionId, d]) => ({ tenantId: ctx.tenantId, selectionId, setBy: ctx.userId, ...d })) });
    const components = [...fresh].map(([selectionId, d]) => ({ selectionId, ...asJson(d) }));
    await audit.appendInTx(tx, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'COMPONENT_DEADLINE_SET', operation: 'CREATE',
      entityType: 'DocCase', entityId: docCase.id, payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, components },
    });
  }
  const given = new Set(changed.map(c => c.id));
  await addHistory(tx, ctx, [
    ...changed.map((c): HistoryLine => {
      const d = fresh.get(c.id);
      return { selectionId: c.id, round: 1, kind: 'GIVEN', payload: { to, from: c.assignedTo, ...(d ? asJson(d) : {}) } };
    }),
    ...[...fresh].filter(([id]) => !given.has(id)).map(([selectionId, d]): HistoryLine => ({ selectionId, round: 1, kind: 'DATED', payload: asJson(d) })),
  ]);
}

const viewOf = (d: { actualDate: Date; proposedDate: Date | null; version: number }): DeadlineView =>
  ({ actualDate: toKey(d.actualDate), proposedDate: dayIn(d.proposedDate), version: d.version });

/** Moves our date, or the government's together with ours. Always with a reason, never onto an old copy. */
export async function changeDates(
  tx: Tx, audit: AuditService, ctx: TenantContext, selectionId: string, body: Record<string, unknown>, docCase: { id: string; caseNumber: string | null },
): Promise<DeadlineView> {
  if (!(await deadlinesOn(tx, ctx.tenantId))) throw new BusinessRuleViolationError(NOT_ON);
  const now = await tx.componentDeadline.findFirst({ where: { tenantId: ctx.tenantId, selectionId, closedAt: null } });
  if (!now) throw new BusinessRuleViolationError('This component has no dates yet. Assign it first.');
  if (!Number.isInteger(body.version)) throw wrong('version', 'version must be a whole number.');
  if (body.version !== now.version) throw new ConflictError();

  const reason = readText(body.reason, 'reason', 'Give the reason.');
  const [cal, safety, today] = [await loadPlanningCalendar(tx, ctx.tenantId), await loadSafety(tx, ctx.tenantId), indiaToday()];
  const moved = body.actualDate !== undefined;
  const actualDate = moved ? readActual(body.actualDate, today) : now.actualDate;
  if (moved && toKey(actualDate) === toKey(now.actualDate)) throw wrong('actualDate', 'This is the same date.');
  if (!moved && !body.proposedDate) throw wrong('proposedDate', 'Choose a Proposed Date.');
  const ours = readProposed(body.proposedDate, actualDate, today, cal, safety, () => reason);
  if (!moved && dayIn(ours.proposedDate) === dayIn(now.proposedDate)) throw wrong('proposedDate', 'This is the same date.');

  const next = { actualDate, ...ours, source: moved ? reason : now.source, version: now.version + 1 };
  const saved = await tx.componentDeadline.updateMany({
    where: { id: now.id, tenantId: ctx.tenantId, version: now.version }, data: { ...next, setBy: ctx.userId, setAt: new Date() },
  });
  if (saved.count === 0) throw new ConflictError();

  const before = { actualDate: toKey(now.actualDate), proposedDate: dayIn(now.proposedDate) };
  const after = { actualDate: toKey(actualDate), proposedDate: dayIn(ours.proposedDate) };
  await addHistory(tx, ctx, [{ selectionId, round: now.round, kind: moved ? 'ACTUAL_CHANGED' : 'PROPOSED_CHANGED', payload: { ...after, before, reason } }]);
  await audit.appendInTx(tx, {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'COMPONENT_DEADLINE_CHANGED', operation: 'UPDATE',
    entityType: 'DocCase', entityId: docCase.id, payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, ...after, reason }, beforeState: before, afterState: after,
  });
  return viewOf(next);
}

/** Everything the screen needs to show and check dates: the present dates and the firm's calendar. */
export async function caseDeadlines(prisma: PrismaClient, tenantId: string, selectionIds: string[]) {
  const [rows, calendar, safety] = await Promise.all([
    prisma.componentDeadline.findMany({ where: { tenantId, selectionId: { in: selectionIds }, closedAt: null } }),
    prisma.workingCalendar.findUnique({ where: { tenantId }, include: { holidays: { where: { tenantId }, orderBy: { date: 'asc' } } } }),
    loadSafety(prisma, tenantId),
  ]);
  return {
    safety,
    today: toKey(indiaToday()),
    workingWeekdays: calendar?.workingWeekdays ?? [1, 2, 3, 4, 5],
    holidays: (calendar?.holidays ?? []).map(h => ({ date: toKey(h.date), name: h.label })),
    bySelection: Object.fromEntries(rows.map(r => [r.selectionId, viewOf(r)])) as Record<string, DeadlineView>,
  };
}

/** Newest first. ponytail: the last 500 lines, pages when a component ever gets that many. */
export async function deadlineHistory(prisma: PrismaClient, tenantId: string, selectionId: string) {
  const rows = await prisma.componentDeadlineEvent.findMany({ where: { tenantId, selectionId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: MAX_LINES });
  const lines = rows.map(r => ({ ...r, payload: r.payload as Record<string, unknown> }));
  const people = await loadComponentAssignees(prisma, tenantId, lines.flatMap(l => [l.actorUserId, l.payload.to, l.payload.from]).filter((x): x is string => typeof x === 'string'));
  const nameOf = (id: unknown) => { const p = typeof id === 'string' ? people.get(id) : undefined; return p ? assigneeDisplayName(p) : null; };
  return lines.map(({ id, createdAt, kind, actorUserId, payload: { to, from, ...facts } }) =>
    ({ id, at: createdAt, kind, who: nameOf(actorUserId), toName: nameOf(to), fromName: nameOf(from), ...facts }));
}
