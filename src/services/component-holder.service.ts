import { Prisma, PrismaClient } from '@prisma/client';
import { loadPlanningCalendar } from './case-calendar.service';
import { PlanningCalendar, toKey } from './case-planning.dates';
import type { TenantContext } from './documentation.service';
import { act, advance, begin, firstDayWithNobody, Hold, HoldAct, HoldChange, HoldFacts, indiaDay, indiaMoment, repick, requestAnswerer, stopAnswerer } from '../domain/holder';
import { DEFAULT_SAFETY, deadlineState, dmy, filedLate, Safety } from '../domain/deadline';
import { BusinessRuleViolationError, OpenComponentsError } from '../types/exceptions';
import { resolveDocAssignee } from '../utils/doc-assignee.helper';
import { DeadlineRights, loadDeadlineRights } from '../utils/process-eligibility.helper';
import { assigneeDisplayName } from '../utils/policy-assignment-shape';

/**
 * Who holds the components of a firm, now. The rules are in src/domain/holder.ts; this file feeds them and stores
 * the answer. Reading works out the present and writes nothing. A save calls `settleBefore` ahead of its own change
 * and `recordActs` after it, in one transaction: first what happened since the last save goes into the history, each
 * change with its real moment, then the act.
 *
 * Lock order: the case, then the firm's settings row, then the components, then the activity log. A change of
 * people, leave or days takes the settings row alone (keepStandIns), so it never meets a half-done act.
 */
type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;
type Trio = [keeper: string, deputy: string, administrator: string];
export type StandIns = { since: Date; trio: Trio; safety: Safety; cal: PlanningCalendar; years: Set<number>; leave: { userId: string; from: Date; to: Date }[]; rights: DeadlineRights; docPeople: Map<string, string> };

type Row = {
  id: string; caseId: string; open: boolean; inProcess: boolean; /** Process has seen the case, now or earlier. */ handed: boolean; processStatus: string;
  assignedTo: string | null; assignedAt: Date | null; createdAt: Date; statusChangedAt: Date | null;
  caseOwner: string | null; docAssignedTo: string | null; caseCreatedAt: Date; leadOwner: string | null;
  actualDate: Date | null; proposedDate: Date | null; setAt: Date | null; round: number; version: number | null;
  received: number; total: number; passedOver: string[];
  settledTo: Date | null; holderId: string | null; since: Date | null; answerBy: Date | null; answeredOn: Date | null; idle: number | null; papers: number | null;
  acceptedAt: Date | null; stepText: string | null; stepDay: Date | null; stepOn: Date | null;
  askDay: Date | null; askReason: string | null; askBy: string | null; askAt: Date | null; askNo: string | null;
  /** The filing of this round that stands, or the last one that was sent back (`wrong`). */
  filingId: string | null; number: string | null; filedOn: Date | null; filedAt: Date | null; filedBy: string | null; checkedBy: string | null; checkedAt: Date | null; wrong: string | null; proofName: string | null;
  /** The last request of this round to stop it. */
  stoppedAt: Date | null; stopId: string | null; stopReason: string | null; stopBy: string | null; stopAskedAt: Date | null; stopAnsweredBy: string | null; stopEnded: Date | null;
};
export type HoldRow = Row & { facts: HoldFacts; hold: Hold | null; changes: HoldChange[] };
/** No source and no reason: staff can get this answer, and a manager's own words are for the history. */
export type DeadlineView = { actualDate: string; proposedDate: string | null; version: number };
export type HoldView = {
  holderName: string | null; holding: boolean; /** The Holder is the person who does the work. */ byAssignee: boolean; answerBy: string | null; accepted: boolean;
  ask: { day: string; reason: string; byName: string | null; answererName: string | null } | null;
  refused: string | null;
  step?: { text: string; day: string } | null;
};
/** What was filed or stopped in the present round, as far as this reader may know it. Only what applies is there. */
export type ClosingView = {
  filed?: { on: string; number: string; byName: string | null; mine: boolean; late: boolean };
  checkedByName?: string | null; /** Until which day it has to be checked. */ due?: string | null;
  /** Only on what is over: the round a new government date would end. */ round?: number;
  sentBack?: string; /** Finished before the firm had deadlines. */ beforeChecks?: true;
  stopped?: { reason: string | null; agreedByName: string | null; late: boolean }; // reason: not for staff
  /** `reason` only for who sees every case: a manager's own words are not for staff. */
  stopAsked?: { reason: string | null; byName: string | null; answererName: string | null; myTurn: boolean };
};
/** Columns an act sets besides the Holder itself. */
type Patch = Partial<Pick<Prisma.ComponentHoldUncheckedUpdateInput, 'acceptedAt' | 'stepText' | 'stepOn' | 'papers' | 'askDay' | 'askReason' | 'askBy' | 'askAt' | 'askNo'>>;
/** An act, and what it sets besides the Holder; null when only the people around the component changed. */
export type Recorded = { act: HoldAct; patch?: Patch } | null;
export type Before = { now: Date; standIns: StandIns; settled: Map<string, HoldRow> };

export const NO_REQUEST: Patch = { askDay: null, askReason: null, askBy: null, askAt: null, askNo: null };

/** The three people, leave, days and rights of a firm; null while it has deadlines off. */
/**
 * The rules beyond the two dates: who holds a component, filing and checking, stopping, the closing refusals.
 * Off since 29/12/2026, when the owner found them too complex and kept only the two dates. Nothing they wrote is removed.
 * ponytail: a switch, not a deletion, so it can go back; delete the old paths once the owner is sure.
 */
export const extras = { on: process.env.DEADLINE_EXTRAS === '1' };

export async function loadStandIns(db: Db, tenantId: string): Promise<StandIns | null> {
  if (!extras.on) return null;
  const s = await db.tenantSettings.findUnique({
    where: { tenantId },
    select: { deadlinesSince: true, keeperId: true, deputyId: true, administratorId: true, suggestedSafetyDays: true, minimumSafetyDays: true },
  });
  if (!s?.deadlinesSince) return null;
  const [cal, years, leave, rights] = await Promise.all([
    loadPlanningCalendar(db, tenantId),
    db.holidayYear.findMany({ where: { tenantId }, select: { year: true } }),
    db.userAway.findMany({ where: { tenantId }, select: { userId: true, from: true, to: true } }),
    loadDeadlineRights(db, tenantId),
  ]);
  return {
    since: s.deadlinesSince, trio: [s.keeperId!, s.deputyId!, s.administratorId!], // the database keeps all three while it is on
    safety: { suggested: s.suggestedSafetyDays, minimum: s.minimumSafetyDays }, cal, years: new Set(years.map(y => y.year)), leave, rights,
    docPeople: new Map([...rights.docs].map(id => [id, id])),
  };
}

export async function loadSafety(db: Db, tenantId: string): Promise<Safety> {
  const s = await db.tenantSettings.findUnique({ where: { tenantId }, select: { suggestedSafetyDays: true, minimumSafetyDays: true } });
  return s ? { suggested: s.suggestedSafetyDays, minimum: s.minimumSafetyDays } : DEFAULT_SAFETY;
}

const away = (s: Pick<StandIns, 'leave'>, who: string, day: Date) => s.leave.some(l => l.userId === who && day >= l.from && day <= l.to);
/** Whether one of the three can stand in that day. */
export const standsIn = (s: StandIns): HoldFacts['able'] => (who, _place, day) => s.rights.standIns.has(who) && !away(s, who, day);

/** Components that still have to be filed. Finished, stopped, taken off, or on a case that is over: nobody holds them. */
const OPEN = Prisma.sql`pc."deletedAt" IS NULL AND pa."deletedAt" IS NULL AND c."deletedAt" IS NULL AND l."deletedAt" IS NULL AND pc."processStatus" <> 'COMPLETED' AND pc."stoppedAt" IS NULL
  AND c.status NOT IN ('CLOSED', 'CANCELLED', 'CLOSED_NO_DOCS') AND c."processHandoffState" <> 'COMPLETED'`;

/** The same set, counted by a question of its own, so that a broken list cannot look like a quiet day. */
export async function countOpen(db: Db, tenantId: string): Promise<number> {
  return db.docCasePolicyComponent.count({
    where: {
      tenantId, deletedAt: null, processStatus: { not: 'COMPLETED' }, stoppedAt: null,
      policyAssignment: { deletedAt: null, case: { deletedAt: null, status: { notIn: ['CLOSED', 'CANCELLED', 'CLOSED_NO_DOCS'] }, processHandoffState: { not: 'COMPLETED' }, lead: { deletedAt: null } } },
    },
  });
}

async function loadRows(db: Db, tenantId: string, which: string[] | 'ALL'): Promise<Row[]> {
  if (which !== 'ALL' && !which.length) return [];
  // The ids are unpacked once, ahead of everything: in place, PostgreSQL turned every one into a uuid again for every row
  // as soon as it kept the plan (176 components: 1 second instead of 20 ms).
  const [asked, ids] = which === 'ALL' ? [Prisma.empty, OPEN] : [Prisma.sql`asked AS MATERIALIZED (SELECT unnest(${which}::uuid[]) AS id),`, Prisma.sql`pc.id IN (SELECT id FROM asked)`];
  return db.$queryRaw<Row[]>`
    WITH ${asked} parts AS (
      SELECT pc.id, pc."caseId", pc.round, pc."stoppedAt", (${OPEN}) AS open, (c.status = 'TRANSFERRED_TO_PROCESS' AND c."processHandoffState" = 'ACCEPTED') AS "inProcess",
        (c.status IN ('PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS', 'RETURNED_TO_DOCUMENTATION') OR c."processHandoffState" <> 'NONE' OR c."transferredAt" IS NOT NULL) AS handed,
        pc."processStatus"::text AS "processStatus", pc."assignedTo", pc."assignedAt", pc."createdAt", pc."statusChangedAt",
        c."processAssignedTo" AS "caseOwner", c."assignedTo" AS "docAssignedTo", c."createdAt" AS "caseCreatedAt", l."ownerId" AS "leadOwner"
      FROM "DocCasePolicyComponent" pc
      JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."tenantId" = pc."tenantId"
      JOIN "DocCase" c ON c.id = pc."caseId" AND c."tenantId" = pc."tenantId"
      JOIN "Lead" l ON l.id = c."leadId" AND l."tenantId" = pc."tenantId"
      WHERE pc."tenantId" = ${tenantId}::uuid AND ${ids}
    )
    SELECT parts.*, dl."actualDate", dl."proposedDate", dl."setAt", dl.version, docs.received, docs.total,
      ARRAY(SELECT "userId"::text FROM "ComponentPassedOver" WHERE "tenantId" = ${tenantId}::uuid AND "selectionId" = parts.id) AS "passedOver", h."settledTo", h."holderId", h.since, h."answerBy", h."answeredOn", h.idle, h.papers, h."acceptedAt",
      h."stepText", h."stepDay", h."stepOn", h."askDay", h."askReason", h."askBy", h."askAt", h."askNo",
      f.*, st.*
    FROM parts
    LEFT JOIN "ComponentDeadline" dl ON dl."selectionId" = parts.id AND dl."tenantId" = ${tenantId}::uuid AND dl."closedAt" IS NULL
    LEFT JOIN "ComponentHold" h ON h."selectionId" = parts.id AND h."tenantId" = ${tenantId}::uuid
    CROSS JOIN LATERAL (
      SELECT count(DISTINCT d.id)::int AS total, count(DISTINCT d.id) FILTER (WHERE d."processRequirementStatus" = 'RECEIVED_BY_PROCESS')::int AS received
      FROM "DocCaseDocumentComponentSource" s JOIN "DocCaseDocument" d ON d.id = s."documentId" AND d."deletedAt" IS NULL
      WHERE s."tenantId" = ${tenantId}::uuid AND s."deletedAt" IS NULL AND s."policyComponentId" = parts.id
    ) docs
    LEFT JOIN LATERAL (
      SELECT id AS "filingId", number, "filedOn", "filedAt", "filedBy", "checkedBy", "checkedAt", wrong, "originalFilename" AS "proofName" FROM "ComponentFiling"
      WHERE "tenantId" = ${tenantId}::uuid AND "selectionId" = parts.id AND round = parts.round ORDER BY wrong IS NULL DESC, "filedAt" DESC LIMIT 1
    ) f ON true
    LEFT JOIN LATERAL (
      SELECT id AS "stopId", reason AS "stopReason", "askedBy" AS "stopBy", "askedAt" AS "stopAskedAt", "answeredBy" AS "stopAnsweredBy", "endedAt" AS "stopEnded" FROM "ComponentStop"
      WHERE "tenantId" = ${tenantId}::uuid AND "selectionId" = parts.id AND round = parts.round ORDER BY "askedAt" DESC LIMIT 1
    ) st ON true
    ORDER BY parts.id`;
}

/** Filed, and nobody has checked it yet. */
export const waitsForCheck = (r: Row) => !!r.filingId && !r.checkedBy;

function factsOf(r: Row, s: StandIns): HoldFacts {
  const { workers, owners, docs, standIns, daters, checkers } = s.rights;
  const worker = r.inProcess ? r.assignedTo : resolveDocAssignee(r.leadOwner, r.docAssignedTo, r.caseCreatedAt, s.docPeople);
  return {
    actual: r.actualDate, proposed: r.proposedDate,
    chain: [worker, r.inProcess ? r.caseOwner : null, ...s.trio],
    givenOn: indiaDay((r.inProcess ? r.assignedAt : null) ?? r.setAt ?? r.createdAt),
    notStarted: r.processStatus === 'NOT_STARTED', papersMissing: r.received < r.total,
    yearConfirmed: !r.actualDate || s.years.has(r.actualDate.getUTCFullYear()),
    filing: waitsForCheck(r) ? { by: r.filedBy! } : null, mayCheck: who => checkers.has(who),
    able: (who, place, day) => {
      const right = place === 0 ? (r.inProcess ? workers : docs) : place === 1 ? owners : standIns;
      // Without a date the work is to find it out, so who may not type one is passed by.
      return right.has(who) && (place > 1 || !!r.actualDate || daters.has(who)) && !away(s, who, day);
    },
  };
}

const latest = (...days: (Date | null)[]) => new Date(Math.max(...days.map(d => d?.getTime() ?? 0)));

/** Works a component out up to `now`. A component without a row starts at the last thing that happened to it. */
function settle(r: Row, s: StandIns, now: Date): HoldRow {
  const facts = factsOf(r, s);
  if (!r.open) return { ...r, facts, hold: null, changes: [] };
  let hold: Hold, changes: HoldChange[] = [];
  if (r.settledTo) {
    hold = { holderId: r.holderId, answerBy: r.answerBy, answeredOn: r.answeredOn, stepDay: r.stepDay, idle: r.idle ?? 0, passedOver: r.passedOver, settledTo: r.settledTo };
  } else {
    const start = latest(indiaMoment(s.since, '00:00'), r.createdAt, r.assignedAt, r.setAt, r.statusChangedAt);
    ({ hold, changes } = begin(facts, start < now ? start : now, s.cal));
  }
  const then = advance(facts, hold, now, s.cal);
  changes = [...changes, ...then.changes];
  hold = then.hold;
  // The case went to the other department, or one of the three was replaced: not somebody of this order any more.
  if (!hold.holderId || !facts.chain.includes(hold.holderId)) {
    const next = repick(facts, hold, now, s.cal);
    return { ...r, facts, hold: next.hold, changes: [...changes, ...next.changes] };
  }
  return { ...r, facts, hold, changes };
}

/** The components asked for, or all open ones of the firm, worked out up to now. Writes nothing. */
export async function loadHolds(db: Db, tenantId: string, s: StandIns, which: string[] | 'ALL', now: Date): Promise<HoldRow[]> {
  return (await loadRows(db, tenantId, which)).map(r => settle(r, s, now));
}

const stamp = (d: Date | null) => d && d.toISOString();

async function save(tx: Tx, tenantId: string, rows: HoldRow[], actor: string | null, now: Date): Promise<void> {
  const held = rows.filter((r): r is HoldRow & { hold: Hold } => !!r.hold), ids = rows.map(r => r.id);
  if (!rows.length) return;
  const lines = JSON.stringify(held.map(({ id, hold: h, changes, since }) => ({
    selectionId: id, holderId: h.holderId, since: stamp(changes.at(-1)?.at ?? since ?? now), answerBy: stamp(h.answerBy),
    answeredOn: h.answeredOn && toKey(h.answeredOn), stepDay: h.stepDay && toKey(h.stepDay), idle: h.idle, settledTo: stamp(h.settledTo),
  })));
  if (held.length) await tx.$executeRaw`
    INSERT INTO "ComponentHold" ("tenantId", "selectionId", "holderId", since, "answerBy", "answeredOn", "stepDay", idle, "settledTo")
    SELECT ${tenantId}::uuid, x."selectionId", x."holderId", x.since, x."answerBy", x."answeredOn", x."stepDay", x.idle, x."settledTo"
    FROM jsonb_to_recordset(${lines}::jsonb) AS x("selectionId" uuid, "holderId" uuid, since timestamp, "answerBy" timestamp, "answeredOn" date, "stepDay" date, idle int, "settledTo" timestamp)
    ON CONFLICT ("tenantId", "selectionId") DO UPDATE SET "holderId" = EXCLUDED."holderId", since = EXCLUDED.since, "answerBy" = EXCLUDED."answerBy",
      "answeredOn" = EXCLUDED."answeredOn", "stepDay" = EXCLUDED."stepDay", idle = EXCLUDED.idle, "settledTo" = EXCLUDED."settledTo"`;
  await tx.componentPassedOver.deleteMany({ where: { tenantId, selectionId: { in: ids } } });
  const passed = held.flatMap(r => r.hold.passedOver.map(userId => ({ tenantId, selectionId: r.id, userId })));
  if (passed.length) await tx.componentPassedOver.createMany({ data: passed });
  const events = rows.flatMap(r => {
    let before = 0; // two changes of one moment keep their order
    return r.changes.map(c => ({
      tenantId, selectionId: r.id, round: r.round, kind: 'HOLDER_CHANGED', createdAt: new Date(before = Math.max(c.at.getTime(), before + 1)),
      actorUserId: c.why === 'NO_ANSWER' || c.why === 'DAY' || c.at < now ? null : actor,
      payload: { to: c.to, from: c.from, why: c.why, savedAt: now.toISOString() },
    }));
  });
  if (events.length) await tx.componentDeadlineEvent.createMany({ data: events });
}

/** Ahead of a change to these components. null: the firm has deadlines off, and nothing below may happen. */
export async function settleBefore(tx: Tx, ctx: TenantContext, selectionIds: string[], now = new Date()): Promise<Before | null> {
  const on = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "TenantSettings" WHERE "tenantId" = ${ctx.tenantId}::uuid AND "deadlinesSince" IS NOT NULL FOR SHARE`;
  if (!extras.on || !on.length || !selectionIds.length) return null;
  await tx.$queryRaw`SELECT 1 FROM "DocCasePolicyComponent" WHERE "tenantId" = ${ctx.tenantId}::uuid AND id IN (${Prisma.join(selectionIds.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
  const standIns = (await loadStandIns(tx, ctx.tenantId))!;
  return { now, standIns, settled: new Map((await loadHolds(tx, ctx.tenantId, standIns, selectionIds, now)).map(r => [r.id, r])) };
}

/** After the change: what had happened until now, then the act, saved together with the change itself. */
export async function recordActs(tx: Tx, ctx: TenantContext, before: Before, acts: Map<string, Recorded>): Promise<HoldRow[]> {
  const { now, standIns: s, settled } = before;
  const rows = (await loadRows(tx, ctx.tenantId, [...acts.keys()])).map((r): HoldRow => {
    const facts = factsOf(r, s), was = settled.get(r.id), past = was?.changes ?? [];
    if (!r.open) {
      const gone: HoldChange[] = was?.hold?.holderId ? [{ at: now, from: was.hold.holderId, to: null, why: 'ACT' }] : [];
      return { ...r, facts, hold: null, changes: [...past, ...gone] };
    }
    // Taken up again after it was finished: it starts anew.
    const start = was?.hold ? { hold: was.hold, changes: past } : begin(facts, now, s.cal);
    const done = acts.get(r.id), next = done ? act(facts, start.hold, done.act, s.cal) : repick(facts, start.hold, now, s.cal);
    return { ...r, facts, hold: next.hold, changes: [...start.changes, ...next.changes] };
  });
  await save(tx, ctx.tenantId, rows, ctx.userId, now);
  const closed = rows.filter(r => !r.hold).map(r => r.id);
  if (closed.length) await tx.componentHold.deleteMany({ where: { tenantId: ctx.tenantId, selectionId: { in: closed } } });
  for (const r of rows) {
    const done = acts.get(r.id);
    if (!r.hold || !done) continue;
    // Whoever works on it has it: no need to press "I have it" as well.
    const patch: Patch = { ...(r.inProcess && done.act.by === r.assignedTo && !r.acceptedAt ? { acceptedAt: now } : {}), ...done.patch };
    if (Object.keys(patch).length) await tx.componentHold.update({ where: { tenantId_selectionId: { tenantId: ctx.tenantId, selectionId: r.id } }, data: patch });
  }
  return rows;
}

/**
 * Around a change of a case that puts other people behind its components: another case owner or lead owner, accepted
 * or finished by Process, closed, deleted or back again, other components chosen. What happened until now is written
 * down first, under the names of that time; while there is nothing to work on, nobody holds it and no day counts.
 *
 * Refused as a whole when it would end a component that still has to be filed: that takes a checked filing or an agreed
 * stop, and neither comes through here. So every way to close, take off or delete is shut in this one place.
 */
export async function keepHolders<T>(tx: Tx, ctx: TenantContext, where: { caseIds: string[] } | { leadIds: string[] }, change: () => Promise<T>, now = new Date()): Promise<T> {
  const which = 'caseIds' in where ? where.caseIds : where.leadIds;
  if (!which.length) return change();
  const settings = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId }, select: { deadlinesSince: true } });
  if (!settings?.deadlinesSince) return change();
  const ids = Prisma.join(which.map(id => Prisma.sql`${id}::uuid`));
  const cases = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "DocCase" WHERE "tenantId" = ${ctx.tenantId}::uuid AND ${'caseIds' in where ? Prisma.sql`id` : Prisma.sql`"leadId"`} IN (${ids}) ORDER BY id FOR UPDATE`;
  // Those taken off as well: the change may bring them back.
  const parts = cases.length ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "DocCasePolicyComponent" WHERE "tenantId" = ${ctx.tenantId}::uuid AND "caseId" IN (${Prisma.join(cases.map(c => Prisma.sql`${c.id}::uuid`))})` : [];
  const before = await settleBefore(tx, ctx, parts.map(p => p.id), now);
  const result = await change();
  if (before) {
    const after = await recordActs(tx, ctx, before, new Map(parts.map(p => [p.id, null])));
    const ended = after.flatMap(r => { const was = before.settled.get(r.id); return was?.open && !r.open ? [was] : []; });
    if (ended.length) throw await stillOpen(tx, ctx.tenantId, before.standIns, ended, now);
  }
  return result;
}

/** For a change that takes a case away from its components without ending them. */
export async function requireNoneOpen(tx: Tx, tenantId: string, caseId: string, now = new Date()): Promise<void> {
  const s = await loadStandIns(tx, tenantId);
  if (!s) return;
  const parts = await tx.docCasePolicyComponent.findMany({ where: { tenantId, caseId, deletedAt: null }, select: { id: true } });
  const open = (await loadHolds(tx, tenantId, s, parts.map(p => p.id), now)).filter(r => r.open);
  if (open.length) throw await stillOpen(tx, tenantId, s, open, now);
}

async function stillOpen(tx: Tx, tenantId: string, s: StandIns, rows: HoldRow[], now: Date): Promise<OpenComponentsError> {
  const [parts, people] = await Promise.all([
    tx.docCasePolicyComponent.findMany({
      where: { tenantId, id: { in: rows.map(r => r.id) }, deletedAt: {} }, // the change being refused may have taken them off
      select: { id: true, component: { select: { name: true } }, policyAssignment: { select: { case: { select: { lead: { select: { company: true, firstName: true, lastName: true } } } } } } },
      orderBy: [{ caseId: 'asc' }, { displayOrder: 'asc' }, { id: 'asc' }],
    }),
    loadNames(tx, tenantId, rows.map(r => r.hold?.holderId)),
  ]);
  const of = new Map(rows.map(r => [r.id, r]));
  return new OpenComponentsError(parts.map(p => {
    const r = of.get(p.id)!, holder = r.hold?.holderId;
    return {
      selectionId: r.id, componentName: p.component.name, clientName: clientOf(p.policyAssignment.case.lead),
      state: waitsForCheck(r) ? 'FILED' : deadlineState(r.actualDate, r.proposedDate, indiaDay(now), s.cal), holderName: (holder && people.get(holder)) || null,
    };
  }));
}
export const clientOf = (lead: { company: string | null; firstName: string | null; lastName: string | null }) => lead.company || [lead.firstName, lead.lastName].filter(Boolean).join(' ') || 'This client';

/**
 * Around every change of who can act and when: the three people, leave, office days, holidays, roles, people leaving.
 * What happened until now is written down first, so the change cannot rewrite it. Refused when it would leave a day on
 * which none of the three can stand in. `moved` is how many components got another Holder by it.
 */
export async function keepStandIns<T>(tx: Tx, tenantId: string, change: () => Promise<T>, now = new Date()): Promise<{ result: T; moved: number }> {
  const on = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "TenantSettings" WHERE "tenantId" = ${tenantId}::uuid AND "deadlinesSince" IS NOT NULL FOR UPDATE`;
  if (!extras.on || !on.length) return { result: await change(), moved: 0 };
  const was = (await loadStandIns(tx, tenantId))!, gapBefore = nobodyOn(was, now);
  const rows = await loadHolds(tx, tenantId, was, 'ALL', now);
  await save(tx, tenantId, rows, null, now);

  const result = await change();

  const is = (await loadStandIns(tx, tenantId))!, gap = nobodyOn(is, now);
  if (gap && (!gapBefore || gap < gapBefore)) throw new BusinessRuleViolationError(`On ${dmy(gap)} nobody would be left to hold the deadlines. Name another person first.`);
  const next = rows.map(r => ({ ...r, facts: factsOf(r, is) })).map((r): HoldRow => ({ ...r, ...repick(r.facts, r.hold!, now, is.cal) }));
  const moved = next.filter(r => r.changes.length);
  await save(tx, tenantId, moved, null, now);
  return { result, moved: moved.length };
}

/** The first day from today on which none of the three can stand in. It can only begin today or with a leave. */
export function nobodyOn(s: StandIns, now: Date): Date | null {
  const today = indiaDay(now);
  return firstDayWithNobody(s.trio, standsIn(s), [today, ...s.leave.map(l => l.from).filter(d => d > today).sort((a, b) => +a - +b)]);
}

export async function loadNames(db: Db, tenantId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const people = unique.length ? await db.user.findMany({ where: { tenantId, id: { in: unique } }, select: { id: true, firstName: true, lastName: true, email: true } }) : [];
  return new Map(people.map(u => [u.id, assigneeDisplayName({ id: u.id, firstName: u.firstName, lastName: u.lastName, emailHandle: u.email.split('@')[0]!, eligible: true })]));
}

const openAsk = (r: Row) => !!r.askDay && !r.askNo && !!r.askBy && !!r.askAt;
export const answererOf = (r: HoldRow, s: StandIns, now: Date) => (openAsk(r) && r.hold ? requestAnswerer(r.facts, r.askBy!, r.askAt!, now, s.cal) : null);

/** What a page shows of a hold. Staff get what concerns them, never a manager's own words about the next step. */
export function viewOf(r: HoldRow, s: StandIns, names: Map<string, string>, reader: { userId: string; viewAll: boolean }, now: Date): HoldView | null {
  if (!r.hold) return null;
  const holding = r.hold.holderId === reader.userId, name = (id: string | null) => (id && names.get(id)) || null;
  return {
    holderName: name(r.hold.holderId), holding, byAssignee: !!r.hold.holderId && r.hold.holderId === r.assignedTo, answerBy: holding || reader.viewAll ? stamp(r.hold.answerBy) : null, accepted: !!r.acceptedAt,
    ask: openAsk(r) ? { day: toKey(r.askDay!), reason: r.askReason ?? '', byName: name(r.askBy), answererName: name(answererOf(r, s, now)) } : null,
    refused: r.askNo,
    ...(reader.viewAll ? { step: r.stepText && r.hold.stepDay ? { text: r.stepText, day: toKey(r.hold.stepDay) } : null } : {}),
  };
}

export const asksToStop = (r: Row) => r.open && !!r.stopId && !r.stopEnded;
/** Whose answer a request to stop waits for. Anybody else who may agree can answer as well. */
export const stopAnswererOf = (r: HoldRow, s: StandIns, now: Date) => (asksToStop(r) ? stopAnswerer(r.facts, r.stopBy!, r.stopAskedAt!, now, s.cal) : null);

export function closingOf(r: HoldRow, s: StandIns, names: Map<string, string>, reader: { userId: string; viewAll: boolean }, now: Date): ClosingView | null {
  const v = whatClosed(r, s, names, reader, now);
  return v && (r.stoppedAt || r.processStatus === 'COMPLETED') ? { ...v, round: r.round } : v;
}
function whatClosed(r: HoldRow, s: StandIns, names: Map<string, string>, reader: { userId: string; viewAll: boolean }, now: Date): ClosingView | null {
  const name = (id: string | null) => (id && names.get(id)) || null;
  if (r.stoppedAt) return { stopped: { reason: reader.viewAll ? r.stopReason ?? '' : null, agreedByName: name(r.stopAnsweredBy), late: !!r.actualDate && indiaDay(r.stoppedAt) > r.actualDate } };
  const who = stopAnswererOf(r, s, now);
  const asked = asksToStop(r) && { stopAsked: { reason: reader.viewAll ? r.stopReason : null, byName: name(r.stopBy), answererName: name(who), myTurn: who === reader.userId } };
  if (r.wrong !== null && r.open) return { sentBack: r.wrong, ...asked };
  if (r.filingId && r.wrong === null) {
    const until = r.hold?.answerBy;
    return {
      filed: { on: toKey(r.filedOn!), number: r.number!, byName: name(r.filedBy), mine: r.filedBy === reader.userId, late: !!r.actualDate && filedLate(r.filedOn!, r.actualDate) },
      ...(r.checkedBy ? { checkedByName: name(r.checkedBy) } : { due: until ? toKey(indiaDay(new Date(until.getTime() - 1))) : null }),
    };
  }
  return asked || (r.processStatus === 'COMPLETED' ? { beforeChecks: true } : null);
}

/** Everybody named in one of these lines. */
export const peopleIn = (r: HoldRow, s: StandIns, now: Date) => [r.hold?.holderId, r.askBy, answererOf(r, s, now), r.filedBy, r.checkedBy, r.stopBy, r.stopAnsweredBy, stopAnswererOf(r, s, now)];

/** The dates and the Holder of each of these components, for one reader; null while the firm has deadlines off. */
export async function loadBoard(db: Db, tenantId: string, selectionIds: string[], reader: { userId: string; viewAll: boolean }, now = new Date(), loaded?: StandIns | null): Promise<{ safety: Safety; dates: Record<string, DeadlineView>; holders: Record<string, HoldView>; closing: Record<string, ClosingView> } | null> {
  if (!extras.on) {
    const rows = await db.componentDeadline.findMany({
      where: { tenantId, selectionId: { in: selectionIds }, closedAt: null },
      select: { selectionId: true, actualDate: true, proposedDate: true, version: true },
    });
    return {
      safety: await loadSafety(db, tenantId), holders: {}, closing: {},
      dates: Object.fromEntries(rows.map(r => [r.selectionId, { actualDate: toKey(r.actualDate), proposedDate: r.proposedDate && toKey(r.proposedDate), version: r.version }])),
    };
  }
  const s = loaded === undefined ? await loadStandIns(db, tenantId) : loaded;
  if (!s) return null;
  const rows = await loadHolds(db, tenantId, s, selectionIds, now);
  const names = await loadNames(db, tenantId, rows.flatMap(r => peopleIn(r, s, now)));
  return {
    safety: s.safety,
    dates: Object.fromEntries(rows.flatMap(r => (r.actualDate ? [[r.id, { actualDate: toKey(r.actualDate), proposedDate: r.proposedDate && toKey(r.proposedDate), version: r.version! }]] : []))),
    holders: Object.fromEntries(rows.flatMap(r => { const v = viewOf(r, s, names, reader, now); return v ? [[r.id, v]] : []; })),
    closing: Object.fromEntries(rows.flatMap(r => { const v = closingOf(r, s, names, reader, now); return v ? [[r.id, v]] : []; })),
  };
}

export async function holdViews(db: Db, tenantId: string, selectionIds: string[], reader: { userId: string; viewAll: boolean }, now = new Date()): Promise<Record<string, HoldView>> {
  return (await loadBoard(db, tenantId, selectionIds, reader, now))?.holders ?? {};
}
