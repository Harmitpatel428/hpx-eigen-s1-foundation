/** What the CRM recorded about a firm's clients, for the Overview line and its history: every client at once, fast. Who may see it is the caller's to decide. */
import { DocEventType, LeadActivityType, LeadStage, Prisma, PrismaClient } from '@prisma/client';

/** The events that move a case, and where to. */
export const EVENTS = {
  HANDOFF_CREATED: 'INCOMING', HANDOFF_RESENT: 'INCOMING', HANDOFF_ACCEPTED: 'ACTIVE', CASE_RETURNED: 'RETURNED', MANAGER_OVERRIDE: 'DOCUMENTATION_READY',
  PROCESS_REVIEW_REQUESTED: 'PENDING_PROCESS_REVIEW', PROCESS_HANDOFF_ACCEPTED: 'TRANSFERRED_TO_PROCESS', PROCESS_HANDOFF_RETURNED: 'RETURNED_TO_DOCUMENTATION',
  PROCESS_CASE_COMPLETED: 'COMPLETED', PROCESS_CASE_REOPENED: 'TRANSFERRED_TO_PROCESS',
} as const satisfies Partial<Record<DocEventType, string>>;
export const LIFECYCLE = Object.keys(EVENTS) as (keyof typeof EVENTS)[];

export const CASE = {
  id: true, leadId: true, caseNumber: true, status: true, handoffState: true, processHandoffState: true, createdAt: true, handoffAt: true, acceptedAt: true, returnedAt: true,
  transferredAt: true, processAcceptedAt: true, processReturnedAt: true, processCompletedAt: true, closedAt: true, reopenedAt: true,
} as const satisfies Prisma.DocCaseSelect;
export type Case = Prisma.DocCaseGetPayload<{ select: typeof CASE }>;
export type Lead = { id: string; stage: LeadStage; createdAt: Date; value: number };

export type CaseEvent = { eventType: DocEventType; createdAt: Date };
/** `from`: the stage it left, when recorded. */
export type Move = { at: Date; to: string; from?: string };

/**
 * Ten thousand clients with everything recorded about them: Prisma needs over a second to hand that out row by row, one text
 * takes a tenth of it. Between the values stand the four separators ASCII has for this. Text a person could have written is
 * taken without them (`typed`), or it could pass for another client's row.
 */
const ROW = '\x1e', COLUMN = '\x1f', ENTRY = '\x1d', PART = '\x1c';
const cells = (text: string | null) => (text ? text.split(ROW).map(r => r.split(COLUMN)) : []);
const entries = (cell?: string) => (cell ? cell.split(ENTRY).map(e => e.split(PART)) : []);
const ms = (column: string) => Prisma.raw(`(date_part('epoch', ${column}) * 1000)::bigint`);
const at = (cell: string) => new Date(Number(cell));
const typed = (column: string) => Prisma.raw(`translate(coalesce(${column}, ''), E'\\x1c\\x1d\\x1e\\x1f', '')`);
const maybe = (cell: string) => (cell ? at(cell) : null);

const text = async (prisma: PrismaClient, query: Prisma.Sql) => cells((await prisma.$queryRaw<{ facts: string | null }[]>`SELECT string_agg(f, ${ROW}) AS facts FROM (${query}) x(f)`)[0].facts);

/** The firm's leads with their stage moves; `only`: these alone. */
export async function leadFacts(prisma: PrismaClient, tenantId: string, only: string[] | null) {
  const mine = (id: string) => (only ? Prisma.sql`AND ${Prisma.raw(id)} = ANY(${only}::uuid[])` : Prisma.empty);
  const [leads, moves] = await Promise.all([
    text(prisma, Prisma.sql`SELECT concat_ws(${COLUMN}, id, stage, ${ms('"createdAt"')}, "expectedValue") FROM "Lead" WHERE "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL ${mine('id')}`),
    text(prisma, Prisma.sql`
      SELECT concat_ws(${COLUMN}, "leadId", string_agg(concat_ws(${PART}, ${ms('"createdAt"')}, ${typed("metadata->>'from'")}, ${typed("metadata->>'to'")}), ${ENTRY} ORDER BY "createdAt")) FROM "LeadActivity"
      WHERE "tenantId" = ${tenantId}::uuid AND type = ${LeadActivityType.STAGE_CHANGE}::"LeadActivityType" AND "deletedAt" IS NULL ${mine('"leadId"')} GROUP BY "leadId"`),
  ]);
  const movesOf = new Map(moves.map(([id, list]) => [id, list]));
  return leads.map(([id, stage, created, value]) => ({
    lead: { id, stage: stage as LeadStage, createdAt: at(created), value: Number(value) } as Lead,
    moves: entries(movesOf.get(id)).map(([when, from, to]): Move => ({ at: at(when), from: from || undefined, to: to || stage })),
  }));
}

/** Where every case of the firm in one of these statuses stands, and since when. */
export async function casesNow(prisma: PrismaClient, tenantId: string, statuses: string[]) {
  const rows = await text(prisma, Prisma.sql`
    SELECT concat_ws(${COLUMN}, id, "leadId", status, "processHandoffState", ${ms('"createdAt"')}, ${Prisma.join(['acceptedAt', 'transferredAt', 'processAcceptedAt'].map(d => Prisma.sql`coalesce(${ms(`"${d}"`)}::text, '')`))})
    FROM "DocCase" WHERE "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL AND status = ANY(${statuses}::"DocCaseStatus"[])`);
  return rows.map(([id, leadId, status, processHandoffState, created, accepted, transferred, processAccepted]) => ({
    id, leadId, status: status as Case['status'], processHandoffState: processHandoffState as Case['processHandoffState'],
    createdAt: at(created), acceptedAt: maybe(accepted), transferredAt: maybe(transferred), processAcceptedAt: maybe(processAccepted),
  }));
}

/** The firm's cases with what the path needs of the lead; `only`: these cases, and those of these leads. */
export async function caseFacts(prisma: PrismaClient, tenantId: string, only: { cases: string[]; leads: string[] } | null) {
  const which = Prisma.sql`c."tenantId" = ${tenantId}::uuid AND c."deletedAt" IS NULL ${only ? Prisma.sql`AND (c.id = ANY(${only.cases}::uuid[]) OR c."leadId" = ANY(${only.leads}::uuid[]))` : Prisma.empty}`;
  const dates = ['createdAt', 'handoffAt', 'acceptedAt', 'returnedAt', 'transferredAt', 'processAcceptedAt', 'processReturnedAt', 'processCompletedAt', 'closedAt', 'reopenedAt'];
  const [cases, events] = await Promise.all([
    text(prisma, Prisma.sql`
      SELECT concat_ws(${COLUMN}, c.id, c."leadId", ${typed('c."caseNumber"')}, c.status, c."handoffState", c."processHandoffState",
        ${Prisma.join(dates.map(d => Prisma.sql`coalesce(${ms(`c."${d}"`)}::text, '')`))}, l.stage, ${ms('l."createdAt"')})
      FROM "DocCase" c JOIN "Lead" l ON l.id = c."leadId" WHERE ${which}`),
    text(prisma, Prisma.sql`
      SELECT concat_ws(${COLUMN}, "caseId", string_agg(concat_ws(${PART}, "eventType", ${ms('"createdAt"')}), ${ENTRY} ORDER BY "createdAt")) FROM "DocCaseEvent"
      WHERE "tenantId" = ${tenantId}::uuid AND "eventType" IN (${Prisma.raw(LIFECYCLE.map(e => `'${e}'`).join(', '))}) ${only ? Prisma.sql`AND "caseId" IN (SELECT c.id FROM "DocCase" c WHERE ${which})` : Prisma.empty}
      GROUP BY "caseId"`),
  ]);
  const eventsOf = new Map(events.map(([id, list]) => [id, list]));
  return cases.map(([id, leadId, caseNumber, status, handoffState, processHandoffState, created, handoff, accepted, returned, transferred, processAccepted, processReturned, processCompleted, closed, reopened, stage, leadCreated]) => ({
    case: {
      id, leadId, caseNumber: caseNumber || null, status, handoffState, processHandoffState, createdAt: at(created), handoffAt: maybe(handoff), acceptedAt: maybe(accepted), returnedAt: maybe(returned),
      transferredAt: maybe(transferred), processAcceptedAt: maybe(processAccepted), processReturnedAt: maybe(processReturned), processCompletedAt: maybe(processCompleted), closedAt: maybe(closed), reopenedAt: maybe(reopened),
    } as Case,
    lead: { id: leadId, stage: stage as LeadStage, createdAt: at(leadCreated), value: 0 } as Lead,
    events: entries(eventsOf.get(id)).map(([eventType, when]) => ({ eventType, createdAt: at(when) }) as CaseEvent),
  }));
}
