/**
 * The speed limits, with 10,000 clients in one firm: a reply that takes too long, asks the database too
 * often or sends too much fails here before anyone waits for it.
 *
 * Time is the fastest of five on a machine with nothing else to do; SPEED_SLACK=3 allows three times as long
 * where other tests run beside it. The number of questions and the size do not depend on the machine: one
 * question per row, or a list sent whole, always shows.
 */
import 'dotenv/config';
import { randomUUID } from 'crypto';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { Prisma, PrismaClient } from '@prisma/client';
import { newCaseCode, writeCaseNumber } from '../../src/domain/caseNumber';
import { PRESET_ROLES } from '../../src/domain/preset-roles';
import type { Person, World } from '../helpers/world';

let questions = 0;
/** Tables a question looked through without naming the firm: right today, slower with every firm that joins. */
const acrossFirms = new Set<string>();
const ofFirms = new Set(Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === 'tenantId')).map((m) => m.name));
const counting = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
counting.$on('query', ({ query }) => {
  questions++;
  for (const [, table, as] of query.matchAll(/FROM "public"\."(\w+)" AS "(t\d+)" WHERE/g)) if (ofFirms.has(table) && !query.includes(`"${as}"."tenantId"`)) acrossFirms.add(table);
});
global.__prisma = counting as unknown as PrismaClient; // the app takes this one, see src/db.ts

const SLACK = Number(process.env.SPEED_SLACK ?? 1), MS = 300, QUESTIONS = 30, KB = 300;
const DOCUMENTATION_EXECUTIVE = ['lead:view', 'doc:view', 'lead:receive:documentation'];

let w: World;
const people: Record<string, Person> = {};

beforeAll(async () => {
  // Not imported above: it brings the app, which must find the counting client.
  w = await (require('../helpers/world') as typeof import('../helpers/world')).openWorld();
  const firm = await w.firm('Ten Thousand Clients');
  people.owner = await w.staff(firm, 'admin');
  people.sales = await w.staff(firm, PRESET_ROLES['Sales Executive'], {}, 'OWN');
  people.docs = await w.staff(firm, DOCUMENTATION_EXECUTIVE, {}, 'OWN');
  people.process = await w.staff(firm, PRESET_ROLES['Process Executive'], {}, 'OWN');
  await fill(firm.id);
  await w.prisma.tenantSettings.upsert({ where: { tenantId: firm.id }, create: { tenantId: firm.id, caseOperationsEngineEnabled: true }, update: { caseOperationsEngineEnabled: true } });
}, 180_000);

afterAll(async () => {
  await everywhere(`DELETE FROM "%s" WHERE "tenantId" = '${people.owner.tenantId}'`);
  await w.close();
  await counting.$disconnect();
}, 120_000);

const run = (statements: string[]) => w.prisma.$transaction(async (tx) => { for (const sql of ['SET LOCAL session_replication_role = replica', ...statements]) await tx.$executeRawUnsafe(sql); }, { timeout: 170_000 });
async function everywhere(sql: string) {
  const tables = await w.prisma.$queryRaw<{ t: string }[]>`SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenantId' AND data_type = 'uuid'`;
  await run(tables.map(({ t }) => sql.replace('%s', t)));
}

/** Every tenth client is the sales person's, every tenth the documentation person's, every tenth is worked on by the process person. */
async function fill(firm: string) {
  const [f, sales, docs, process, policy] = [firm, people.sales.id, people.docs.id, people.process.id, randomUUID()].map((id) => `'${id}'::uuid`);
  const at = `(now() at time zone 'utc')`;
  await run([
    `CREATE TEMP TABLE c ON COMMIT DROP AS SELECT gen_random_uuid() lead, gen_random_uuid() id, gen_random_uuid() deal, gen_random_uuid() bill, gen_random_uuid() pa, CASE n % 10 WHEN 0 THEN ${sales} WHEN 1 THEN ${docs} ELSE gen_random_uuid() END AS owner, n, n % 10 AS who, n % 20 AS st, ${at} - (n % 700) * interval '1 day' AS born, lpad(n::text, 5, '0') AS no FROM generate_series(1, 10000) n`,
    `INSERT INTO "Lead"(id, "tenantId", "firstName", "lastName", email, phone, company, stage, "ownerId", "expectedValue", "followUpDate", "createdAt", "updatedAt")
     SELECT lead, ${f}, 'Asha', 'Client ' || no, 'client' || no || '@client.test', '+9198250' || no, 'Company ' || no, (CASE WHEN n % 3 = 0 THEN 'CONVERTED' ELSE 'QUALIFIED' END)::"LeadStage", owner, 1000 + n, CASE WHEN n % 4 = 0 THEN ${at} + (n % 60 - 20) * interval '1 day' END, born, born FROM c`,
    `INSERT INTO "LeadActivity"(id, "tenantId", "leadId", type, state, subject, metadata, "createdAt", "updatedAt")
     SELECT gen_random_uuid(), ${f}, lead, 'STAGE_CHANGE', 'COMPLETED', 'Stage changed', jsonb_build_object('from', CASE i WHEN 1 THEN 'NEW' ELSE 'CONTACTED' END, 'to', CASE i WHEN 1 THEN 'CONTACTED' ELSE 'QUALIFIED' END), born + i * interval '1 day', born FROM c, generate_series(1, 2) i`,
    `INSERT INTO "DocCase"(id, "tenantId", "leadId", "caseNumber", "caseCode", status, "handoffState", "processHandoffState", "handoffAt", "acceptedAt", "transferredAt", "processAcceptedAt", "processCompletedAt", "assignedTo", "processAssignedTo", "isReady", "createdBy", "createdAt", "updatedAt")
     SELECT id, ${f}, lead, 'SPEED-' || substr(md5(id::text), 1, 8), upper(substr(md5(id::text), 1, 8)),
       (CASE WHEN st = 0 THEN 'INCOMING' WHEN st < 9 THEN 'ACTIVE' WHEN st = 9 THEN 'DOCUMENTATION_READY' WHEN st = 10 THEN 'PENDING_PROCESS_REVIEW' ELSE 'TRANSFERRED_TO_PROCESS' END)::"DocCaseStatus",
       (CASE st WHEN 0 THEN 'HANDED_OFF' ELSE 'ACCEPTED' END)::"HandoffState", (CASE WHEN st < 10 THEN 'NONE' WHEN st = 10 THEN 'PENDING_REVIEW' WHEN st < 15 THEN 'ACCEPTED' ELSE 'COMPLETED' END)::"ProcessHandoffState",
       born + interval '3 days', CASE WHEN st > 0 THEN born + interval '4 days' END, CASE WHEN st > 9 THEN born + interval '9 days' END, CASE WHEN st > 10 THEN born + interval '10 days' END, CASE WHEN st > 14 THEN born + interval '20 days' END,
       CASE WHEN st > 0 THEN gen_random_uuid() END, CASE WHEN st > 10 THEN CASE who WHEN 2 THEN ${process} ELSE gen_random_uuid() END END, st > 8, ${sales}, born + interval '3 days', born + interval '3 days' FROM c`,
    `INSERT INTO "DocCaseEvent"(id, "tenantId", "caseId", "eventType", payload, "createdAt")
     SELECT gen_random_uuid(), ${f}, id, t::"DocEventType", '{}', born + d * interval '1 day' FROM c, (VALUES ('HANDOFF_CREATED', 3, 0), ('HANDOFF_ACCEPTED', 4, 1), ('DOCUMENT_UPLOADED', 5, 1), ('DOCUMENT_UPLOADED', 6, 1), ('PROCESS_REVIEW_REQUESTED', 9, 10), ('PROCESS_HANDOFF_ACCEPTED', 10, 11), ('PROCESS_CASE_COMPLETED', 20, 15)) e(t, d, since) WHERE st >= since`,
    `INSERT INTO "CaseType"(id, "tenantId", key, name, status, "displayOrder", "createdAt", "updatedAt") VALUES (${policy}, ${f}, 'speed', 'Import Export Code', 'ACTIVE', 1, ${at}, ${at})`,
    `CREATE TEMP TABLE cc ON COMMIT DROP AS SELECT gen_random_uuid() id, i FROM generate_series(1, 3) i`,
    `INSERT INTO "CaseTypeComponent"(id, "tenantId", "caseTypeId", name, "isMandatory", "displayOrder", "createdAt", "updatedAt") SELECT id, ${f}, ${policy}, 'Part ' || i, true, i, ${at}, ${at} FROM cc`,
    `INSERT INTO "DocCasePolicyAssignment"(id, "tenantId", "caseId", "caseTypeId", "createdAt", "updatedAt") SELECT pa, ${f}, id, ${policy}, born, born FROM c WHERE st > 0`,
    `CREATE TEMP TABLE p ON COMMIT DROP AS SELECT gen_random_uuid() id, gen_random_uuid() doc, c.id AS file, c.pa, cc.id AS part, cc.i, c.n, c.born, c.st, c.who FROM c, cc WHERE st > 0`,
    `INSERT INTO "DocCasePolicyComponent"(id, "tenantId", "caseId", "policyAssignmentId", "componentId", "displayOrder", "assignedTo", "assignedAt", "processStatus", "createdAt", "updatedAt")
     SELECT id, ${f}, file, pa, part, i, CASE WHEN st > 10 AND who = 2 THEN ${process} END, CASE WHEN st > 10 AND who = 2 THEN born + interval '10 days' END, 'NOT_STARTED', born, born FROM p`,
    `INSERT INTO "DocCaseDocument"(id, "tenantId", "caseId", name, "isMandatory", "displayOrder", status, "policyAssignmentId", "policyComponentId", "createdAt", "updatedAt")
     SELECT doc, ${f}, file, 'Paper ' || i, true, i, (ARRAY['PENDING_COLLECTION','RECEIVED','UNDER_VERIFICATION','APPROVED','REJECTED','EXPIRED'])[1 + (n + i) % 6]::"DocDocumentStatus", pa, id, born, born FROM p`,
    `INSERT INTO "DocCaseDocumentComponentSource"(id, "tenantId", "caseId", "documentId", "policyAssignmentId", "policyComponentId", "componentId", "createdAt", "updatedAt") SELECT gen_random_uuid(), ${f}, file, doc, pa, id, part, born, born FROM p`,
    `INSERT INTO "Opportunity"(id, "tenantId", "leadId", "ownerId", title, value, stage, "createdAt", "updatedAt") SELECT deal, ${f}, lead, owner, 'Professional Services', 1000 + n, 'CLOSED_WON', born, born FROM c`,
    `INSERT INTO "Invoice"(id, "tenantId", "opportunityId", "invoiceNumber", "invoiceDate", amount, "taxPercentage", "taxAmount", "totalAmount", status, "billingName", "createdAt", "updatedAt") SELECT bill, ${f}, deal, 'INV-' || no, born, 1000, 18, 180, 1180, 'SENT', 'Company ' || no, born, born FROM c`,
    `INSERT INTO "Payment"(id, "tenantId", "invoiceId", amount, method, status, "paidAt", "createdAt", "updatedAt") SELECT gen_random_uuid(), ${f}, bill, 1180, 'UPI', 'RECEIVED', born, born, born FROM c WHERE n % 3 > 0`,
  ]);
  await w.prisma.$executeRawUnsafe('ANALYZE');
}

/** Who asks for what; where another limit than the common one applies, it says so. */
const REPLIES: Array<[who: string, path: string, limits?: { ms?: number; questions?: number; kb?: number }]> = [
  ['owner', '/users/me'],
  ['owner', '/dashboard/metrics'], ['owner', '/dashboard/line'], ['owner', '/dashboard/journeys', { ms: 1000, kb: 750 }] /* every client's last 90 days: the one reply above the limit, and the page stands before it arrives */, ['docs', '/dashboard/line'], ['docs', '/dashboard/journeys'], ['process', '/dashboard/journeys'],
  ['owner', '/leads?page=1&pageSize=100'], ['owner', '/leads?search=client%2077&page=1&pageSize=100'], ['sales', '/leads?page=1&pageSize=100'], ['owner', '/leads?deal=closed&page=1&pageSize=100'], ['owner', '/leads/stage-counts'], ['owner', '/lead-activities?filter=OVERDUE&page=1&pageSize=50'],
  ['owner', '/documentation/cases?pageSize=50'], ['owner', '/documentation/cases?search=client%2077&pageSize=50'], ['owner', '/documentation/dashboard'], ['owner', '/cases/incoming'],
  ['docs', '/documentation/cases?pageSize=50'], ['docs', '/documentation/cases?search=client%2077&pageSize=50'], ['docs', '/documentation/dashboard'],
  ['owner', '/process/cases?pageSize=50'], ['owner', '/process/dashboard'], ['owner', '/process/component-counts'], ['process', '/process/cases?pageSize=50'], ['process', '/process/dashboard'], ['process', '/process/components/mine', { kb: 500 }] /* all of one person's work: the page counts and searches it itself */,
  ['owner', '/process/components?pageSize=50'], ['owner', '/process/components?search=client%2077&sort=company&pageSize=50'], ['owner', '/process/components/tracking'], ['owner', '/process/components?state=open&pageSize=5'], ['process', '/process/components?mine=1&pageSize=50'],
  ['owner', '/invoices?limit=100'], ['owner', '/invoices?owing=true', { kb: 600 }] /* every unpaid invoice, for the payment form */, ['owner', '/payments?limit=100'], ['owner', '/opportunities'],
];

describe('with 10,000 clients', () => {
  it.each(REPLIES)('%s: %s', async (who, path, limits = {}) => { // the default matters: jest takes a third parameter without one for its "done"
    const ms: number[] = []; let asked = 0, kb = 0;
    acrossFirms.clear();
    for (let i = 0; i < 5; i++) {
      questions = 0;
      const start = performance.now(), reply = await w.call('GET', path, { as: people[who] });
      ms.push(performance.now() - start); asked = questions; kb = reply.text.length / 1024;
      expect(reply.status).toBe(200);
    }
    const reached = { ms: Math.round(Math.min(...ms)), questions: asked, kb: Math.round(kb) }, allowed = { ms: MS, questions: QUESTIONS, kb: KB, ...limits };
    allowed.ms *= SLACK;
    expect([...acrossFirms]).toEqual([]);
    if (process.env.PRINT) console.log(`${who} ${path}: ${Object.values(reached).join(', ')}`);
    expect((['ms', 'questions', 'kb'] as const).filter((of) => reached[of] > allowed[of]).map((of) => `${of}: ${reached[of]}, allowed ${allowed[of]}`)).toEqual([]);
  }, 60_000);

  /** Every visit costs the server this much; a thousand clients at one moment cost it a thousand times. */
  it('a client opens a file, and the open page asks again', async () => {
    const file = await w.prisma.docCase.findFirstOrThrow({ where: { tenantId: people.owner.tenantId, status: 'ACTIVE' }, select: { id: true } });
    const phone = '+919825022001', caseCode = newCaseCode(), caseNumber = writeCaseNumber('HPX', caseCode), at = (await w.call('GET', '/firm', { as: people.owner })).body.portalUrl.replace('/p/', '');
    await w.prisma.docCase.update({ where: { id: file.id }, data: { caseCode, caseNumber, portalEnabledAt: new Date(), portalPhoneSnapshot: phone } });
    const open = () => w.call('POST', '/portal/open', { body: { at, caseId: caseNumber, phone } });
    expect((await open()).status).toBe(200);
    questions = 0; const { body: { token } } = await open(); const opening = questions;
    questions = 0; const again = await w.call('GET', '/portal/file', { as: { token } }); const asking = questions;
    expect(again.status).toBe(200);
    // Opening: three tries counted and given back (6), file, phone, the try, the visit, and what the page shows (6). Asking again: the visit and what the page shows.
    expect({ opening, asking }).toEqual({ opening: 16, asking: 7 });
  }, 60_000);
});
