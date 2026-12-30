import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import { parseDateOnly } from './case-calendar.service';
import { PlanningCalendar, toKey } from './case-planning.dates';
import type { TenantContext } from './documentation.service';
import { actualError, dmy, proposedError, Safety, suggestProposed } from '../domain/deadline';
import { Before, DeadlineView, extras, loadBoard, loadHolds, loadStandIns } from './component-holder.service';
import { today as indiaToday } from '../domain/billing';
import { assigneeDisplayName, loadComponentAssignees } from '../utils/policy-assignment-shape';
import { BusinessRuleViolationError, ConflictError, ValidationError } from '../types/exceptions';

/**
 * The two dates of a component and their history. Everything here runs inside the caller's transaction,
 * which holds the lock on the case, so a person, the dates and the history are saved together or not at all.
 */
type Tx = Prisma.TransactionClient;
type Dates = { actualDate: Date; proposedDate: Date | null; source: string; noRoomReason: string | null };
export type HistoryLine = { selectionId: string; round: number; kind: 'GIVEN' | 'DATED' | 'PROPOSED_CHANGED' | 'ACTUAL_CHANGED' | 'ACCEPTED' | 'NEXT_STEP' | 'DAYS_ASKED' | 'DAYS_REFUSED' | 'FILED' | 'CHECKED' | 'SENT_BACK' | 'STOP_ASKED' | 'STOP_AGREED' | 'STOP_REFUSED' | 'NEW_ROUND'; payload: Prisma.InputJsonObject };

const MAX_TEXT = 300;
const MAX_LINES = 500;
export const NOT_ON = 'Deadlines are not switched on for this firm.';
const NO_ACTUAL = 'Type the Actual Date.';
const ALONE = 'No room for a Proposed Date. Assign this one by itself.';

export const wrong = (field: string, message: string) => new ValidationError(message, { [field]: message });
const dayIn = (v: Date | null) => (v ? toKey(v) : null);
export const asJson = (d: Dates) => ({
  actualDate: toKey(d.actualDate), proposedDate: dayIn(d.proposedDate), source: d.source, ...(d.noRoomReason ? { noRoomReason: d.noRoomReason } : {}),
});

export async function deadlinesOn(client: PrismaClient | Tx, tenantId: string): Promise<boolean> {
  const row = await client.tenantSettings.findUnique({ where: { tenantId }, select: { deadlinesSince: true } });
  return !!row?.deadlinesSince;
}

export function readDay(v: unknown, field: string, missing: string): Date {
  if (v === undefined || v === null || v === '') throw wrong(field, missing);
  try { return parseDateOnly(typeof v === 'string' && v.length === 10 ? v : null); } catch { throw wrong(field, 'This is not a date.'); }
}
export function readText(v: unknown, field: string, missing: string, most = MAX_TEXT): string {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) throw wrong(field, missing);
  if (text.length > most) throw wrong(field, `At most ${most} characters.`);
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

export function readNew(input: unknown, today: Date, cal: PlanningCalendar, safety: Safety): Dates {
  const v = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const actualDate = readActual(v.actualDate, today);
  const ours = readProposed(v.proposedDate, actualDate, today, cal, safety, () => readText(v.noRoomReason, 'noRoomReason', 'Say why there is no room for a Proposed Date.'));
  return { actualDate, ...ours, source: readText(v.source, 'source', 'Say where you read the Actual Date.') };
}

/**
 * Which of these components get dates with this assignment. Off (`before` is null): none may be sent. On: one that has none
 * needs them, one that has them refuses more (somebody else was first).
 */
export async function datesForAssign(tx: Tx, ctx: TenantContext, before: Before | null, selectionIds: string[], sent: Map<string, unknown>, several = false): Promise<Map<string, Dates>> {
  const fresh = new Map<string, Dates>();
  if (!extras.on) return twoDates(tx, ctx, selectionIds, sent, several);
  if (!before) {
    if (sent.size) throw new BusinessRuleViolationError(NOT_ON);
    return fresh;
  }
  const dated = new Set((await tx.componentDeadline.findMany({
    where: { tenantId: ctx.tenantId, selectionId: { in: selectionIds }, closedAt: null }, select: { selectionId: true },
  })).map(r => r.selectionId));
  if ([...sent.keys()].some(id => dated.has(id))) throw new ConflictError();

  const undated = [...new Set(selectionIds)].filter(id => !dated.has(id));
  const { cal, safety } = before.standIns, today = indiaToday(before.now);
  if (!several) return new Map(undated.map(id => [id, readNew(sent.get(id), today, cal, safety)]));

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
  return fresh;
}

/** The two dates and nothing else. A component without dates cannot be given; one that has them may be sent new ones. */
async function twoDates(tx: Tx, ctx: TenantContext, selectionIds: string[], sent: Map<string, unknown>, several: boolean): Promise<Map<string, Dates>> {
  const ids = [...new Set(selectionIds)], fresh = new Map<string, Dates>(), fields: Record<string, string> = {};
  const dated = new Set((await tx.componentDeadline.findMany({
    where: { tenantId: ctx.tenantId, selectionId: { in: ids }, closedAt: null }, select: { selectionId: true },
  })).map(r => r.selectionId));
  for (const id of ids) {
    if (!sent.has(id) && dated.has(id)) continue;
    try {
      const v = (sent.get(id) ?? {}) as Record<string, unknown>;
      const actualDate = readActual(v.actualDate, indiaToday());
      const proposedDate = readDay(v.proposedDate, 'proposedDate', 'Choose a Proposed Date.');
      if (proposedDate >= actualDate) throw wrong('proposedDate', 'The Proposed Date must be before the Actual Date.');
      fresh.set(id, { actualDate, proposedDate, source: 'Typed when assigning', noRoomReason: null }); // the column may not be empty
    } catch (e) {
      if (!several || !(e instanceof ValidationError)) throw e;
      fields[id] = e.message;
    }
  }
  if (Object.keys(fields).length) throw new ValidationError('Some components still need their dates.', fields);
  return fresh;
}

/** Saves what twoDates read: new dates, or new ones over old ones, with the old ones kept in the history. */
export async function saveTwoDates(
  tx: Tx, audit: AuditService, ctx: TenantContext, to: string, sent: Map<string, Dates>,
  changed: { id: string; assignedTo: string | null }[], docCase: { id: string; caseNumber: string | null }, now = new Date(),
): Promise<void> {
  const ids = [...new Set([...sent.keys(), ...changed.map(c => c.id)])];
  const [parts, open] = await Promise.all([
    tx.docCasePolicyComponent.findMany({ where: { tenantId: ctx.tenantId, id: { in: ids } }, select: { id: true, round: true } }),
    tx.componentDeadline.findMany({ where: { tenantId: ctx.tenantId, selectionId: { in: ids }, closedAt: null } }),
  ]);
  const round = new Map(parts.map(p => [p.id, p.round])), had = new Map(open.map(r => [r.selectionId, r]));
  const lines: HistoryLine[] = changed.map(c => ({ selectionId: c.id, round: round.get(c.id)!, kind: 'GIVEN', payload: { to, from: c.assignedTo } }));
  const set: Record<string, unknown>[] = [];
  for (const [selectionId, d] of sent) {
    const was = had.get(selectionId), after = { actualDate: toKey(d.actualDate), proposedDate: dayIn(d.proposedDate) };
    if (!was) {
      await tx.componentDeadline.create({ data: { tenantId: ctx.tenantId, selectionId, round: round.get(selectionId)!, setBy: ctx.userId, setAt: now, ...d } });
      set.push({ selectionId, ...after });
      lines.push({ selectionId, round: round.get(selectionId)!, kind: 'DATED', payload: after });
      continue;
    }
    const old = { actualDate: toKey(was.actualDate), proposedDate: dayIn(was.proposedDate) };
    if (old.actualDate === after.actualDate && old.proposedDate === after.proposedDate) continue;
    const saved = await tx.componentDeadline.updateMany({
      where: { id: was.id, tenantId: ctx.tenantId, version: was.version },
      data: { actualDate: d.actualDate, proposedDate: d.proposedDate, noRoomReason: null, version: was.version + 1, setBy: ctx.userId, setAt: now },
    });
    if (saved.count === 0) throw new ConflictError();
    lines.push({ selectionId, round: was.round, kind: old.actualDate === after.actualDate ? 'PROPOSED_CHANGED' : 'ACTUAL_CHANGED', payload: { ...after, before: old } });
    await audit.appendInTx(tx, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'COMPONENT_DEADLINE_CHANGED', operation: 'UPDATE',
      entityType: 'DocCase', entityId: docCase.id, payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, ...after }, beforeState: old, afterState: after,
    });
  }
  if (set.length) await audit.appendInTx(tx, {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'COMPONENT_DEADLINE_SET', operation: 'CREATE',
    entityType: 'DocCase', entityId: docCase.id, payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, components: set },
  });
  await addHistory(tx, ctx, lines, now);
  // A window that was open meanwhile shows the old person or dates: its save is refused.
  if (lines.length) await tx.docCasePolicyComponent.updateMany({ where: { tenantId: ctx.tenantId, id: { in: [...new Set(lines.map(l => l.selectionId))] } }, data: { statusVersion: { increment: 1 } } });
}

export async function addHistory(tx: Tx, ctx: TenantContext, lines: HistoryLine[], now: Date): Promise<void> {
  if (lines.length) await tx.componentDeadlineEvent.createMany({ data: lines.map(l => ({ ...l, tenantId: ctx.tenantId, actorUserId: ctx.userId, createdAt: now })) });
}

/** After an assignment, firm switched on: the new dates, and one history line for each component that changed. */
export async function saveAssignment(
  tx: Tx, audit: AuditService, ctx: TenantContext, to: string, fresh: Map<string, Dates>,
  changed: { id: string; assignedTo: string | null }[], docCase: { id: string; caseNumber: string | null }, before: Before,
): Promise<void> {
  const { now } = before, roundOf = (id: string) => before.settled.get(id)!.round;
  if (fresh.size) {
    await tx.componentDeadline.createMany({ data: [...fresh].map(([selectionId, d]) => ({ tenantId: ctx.tenantId, selectionId, round: roundOf(selectionId), setBy: ctx.userId, setAt: now, ...d })) });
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
      return { selectionId: c.id, round: roundOf(c.id), kind: 'GIVEN', payload: { to, from: c.assignedTo, ...(d ? asJson(d) : {}) } };
    }),
    ...[...fresh].filter(([id]) => !given.has(id)).map(([selectionId, d]): HistoryLine => ({ selectionId, round: roundOf(selectionId), kind: 'DATED', payload: asJson(d) })),
  ], now);
}

const viewOf = (d: { actualDate: Date; proposedDate: Date | null; version: number }): DeadlineView =>
  ({ actualDate: toKey(d.actualDate), proposedDate: dayIn(d.proposedDate), version: d.version });

/** Moves our date, or the government's together with ours. Always with a reason, never onto an old copy. */
export async function changeDates(
  tx: Tx, audit: AuditService, ctx: TenantContext, before: Before, selectionId: string, body: Record<string, unknown>, docCase: { id: string; caseNumber: string | null },
): Promise<DeadlineView> {
  const now = await tx.componentDeadline.findFirst({ where: { tenantId: ctx.tenantId, selectionId, closedAt: null } });
  if (!now) throw new BusinessRuleViolationError('This component has no dates yet. Assign it first.');
  if (!Number.isInteger(body.version)) throw wrong('version', 'version must be a whole number.');
  if (body.version !== now.version) throw new ConflictError();

  const reason = readText(body.reason, 'reason', 'Give the reason.');
  const { cal, safety } = before.standIns, today = indiaToday(before.now);
  const moved = body.actualDate !== undefined;
  const actualDate = moved ? readActual(body.actualDate, today) : now.actualDate;
  if (moved && toKey(actualDate) === toKey(now.actualDate)) throw wrong('actualDate', 'This is the same date.');
  if (!moved && !body.proposedDate) throw wrong('proposedDate', 'Choose a Proposed Date.');
  const ours = readProposed(body.proposedDate, actualDate, today, cal, safety, () => reason);
  if (!moved && dayIn(ours.proposedDate) === dayIn(now.proposedDate)) throw wrong('proposedDate', 'This is the same date.');

  const next = { actualDate, ...ours, source: moved ? reason : now.source, version: now.version + 1 };
  const saved = await tx.componentDeadline.updateMany({
    where: { id: now.id, tenantId: ctx.tenantId, version: now.version }, data: { ...next, setBy: ctx.userId, setAt: before.now },
  });
  if (saved.count === 0) throw new ConflictError();

  const old = { actualDate: toKey(now.actualDate), proposedDate: dayIn(now.proposedDate) };
  const after = { actualDate: toKey(actualDate), proposedDate: dayIn(ours.proposedDate) };
  await addHistory(tx, ctx, [{ selectionId, round: now.round, kind: moved ? 'ACTUAL_CHANGED' : 'PROPOSED_CHANGED', payload: { ...after, before: old, reason } }], before.now);
  await audit.appendInTx(tx, {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'COMPONENT_DEADLINE_CHANGED', operation: 'UPDATE',
    entityType: 'DocCase', entityId: docCase.id, payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, ...after, reason }, beforeState: old, afterState: after,
  });
  return viewOf(next);
}

/** A component taken off and chosen again: whatever it had before belongs to a round that is over. */
export async function startOver(tx: Tx, tenantId: string, selectionId: string, now = new Date()): Promise<Pick<Prisma.DocCasePolicyComponentUncheckedUpdateInput, 'round' | 'stoppedAt'>> {
  const mine = { tenantId, selectionId };
  const dated = await tx.componentDeadline.updateMany({ where: { ...mine, closedAt: null }, data: { closedAt: now } });
  const used = dated.count || (await tx.componentFiling.count({ where: mine })) || (await tx.componentStop.count({ where: mine }));
  return { stoppedAt: null, ...(used ? { round: { increment: 1 } } : {}) };
}

/** What a page needs to count days and to check a date while somebody types it. */
export async function calendarFor(prisma: PrismaClient, tenantId: string, safety: Safety, now = new Date()) {
  const calendar = await prisma.workingCalendar.findUnique({ where: { tenantId }, include: { holidays: { where: { tenantId }, orderBy: { date: 'asc' } } } });
  return {
    safety,
    today: toKey(indiaToday(now)),
    workingWeekdays: calendar?.workingWeekdays ?? [1, 2, 3, 4, 5],
    holidays: (calendar?.holidays ?? []).map(h => ({ date: toKey(h.date), name: h.label })),
  };
}

/** Everything the screen needs to show and check dates: the present dates, who holds what, and the firm's calendar. */
export async function caseDeadlines(prisma: PrismaClient, tenantId: string, selectionIds: string[], reader: { userId: string; viewAll: boolean }) {
  const board = await loadBoard(prisma, tenantId, selectionIds, reader);
  if (!board) return null; // switched off this moment
  return {
    ...(await calendarFor(prisma, tenantId, board.safety)),
    bySelection: board.dates,
    holders: board.holders,
    closing: board.closing,
  };
}

/**
 * Newest first. A change of Holder that nobody's save has written yet is on it too: for the reader it has happened.
 * ponytail: the last 500 lines, pages when a component ever gets that many.
 */
export async function deadlineHistory(prisma: PrismaClient, tenantId: string, selectionId: string, now = new Date()) {
  const [rows, standIns] = await Promise.all([
    prisma.componentDeadlineEvent.findMany({ where: { tenantId, selectionId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: MAX_LINES }),
    loadStandIns(prisma, tenantId),
  ]);
  const unsaved = standIns ? (await loadHolds(prisma, tenantId, standIns, [selectionId], now)).flatMap(r => r.changes.map(c => ({ ...c, round: r.round }))) : [];
  const isHolder = (kind: string) => (kind === 'HOLDER_CHANGED' ? 1 : 0);
  const lines = [
    ...unsaved.map(({ at, why, from, to, round }, i) => ({ id: `unsaved-${i}`, round, createdAt: at, kind: 'HOLDER_CHANGED', actorUserId: null, payload: { why, from, to } as Record<string, unknown> })).reverse(),
    ...rows.map(({ id, round, createdAt, kind, actorUserId, payload }) => ({ id, round, createdAt, kind, actorUserId, payload: payload as Record<string, unknown> })),
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || isHolder(b.kind) - isHolder(a.kind)); // what an act led to stands above it
  const people = await loadComponentAssignees(prisma, tenantId, lines.flatMap(l => [l.actorUserId, l.payload.to, l.payload.from]).filter((x): x is string => typeof x === 'string'));
  const nameOf = (id: unknown) => { const p = typeof id === 'string' ? people.get(id) : undefined; return p ? assigneeDisplayName(p) : null; };
  return lines.map(({ id, round, createdAt, kind, actorUserId, payload: { to, from, ...facts } }) =>
    ({ id, round, at: createdAt, kind, who: nameOf(actorUserId), toName: nameOf(to), fromName: nameOf(from), ...facts }));
}
