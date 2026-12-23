/**
 * Invoices and Payments: the billing test log (HTTP integration: real app, real PostgreSQL, no mocks).
 *
 * The rule under test: total − payments + refunds = balance, whatever order requests arrive in.
 * Every case returns one line of what happened, compared with one line of what should happen.
 * Set BILLING_LOG=<file> to also write the log as JSON (id, steps, expected, actual, pass).
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, Prisma, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { PRESET_ROLES } from '../../src/domain/preset-roles';
import { RecycleBinCleanupService } from '../../src/services/recycle-bin-cleanup.service';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
let server: http.Server;
let baseUrl: string;
const tenants: string[] = [];

const BILLING = [
  'invoice:view', 'invoice:create', 'invoice:edit', 'invoice:delete',
  'payment:view', 'payment:create', 'payment:edit', 'payment:delete', 'lead:view',
];

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function mkRole(tenantId: string, name: string, slugs: string[], isSystem = false) {
  const role = await prisma.role.create({ data: { tenantId, name, isSystem } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  if (perms.length !== new Set(slugs).size) throw new Error(`missing permissions for ${name}`);
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  return role.id;
}

async function mkUser(tenantId: string, label: string, roleId: string) {
  const u = await prisma.user.create({ data: {
    id: uid(), tenantId, email: `${label}-${uid().slice(0, 8)}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, firstName: label,
  } });
  await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType: ScopeType.ORGANIZATION } });
  const sessionId = uid();
  await prisma.session.create({ data: {
    id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
    ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
  } });
  return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
}

async function mkOrg() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `billing-${tenantId.slice(0, 8)}` } });
  const admin = await mkUser(tenantId, 'admin', await mkRole(tenantId, 'Organization Admin', [...BILLING, 'lead:delete'], true));
  const execRole = await mkRole(tenantId, 'Billing Executive', BILLING);
  const execA = await mkUser(tenantId, 'execA', execRole);
  const execB = await mkUser(tenantId, 'execB', execRole);
  const viewer = await mkUser(tenantId, 'viewer', await mkRole(tenantId, 'Billing Viewer', ['invoice:view', 'payment:view', 'lead:view']));
  const mkLead = (firstName: string, ownerId: string, company: string | null) =>
    prisma.lead.create({ data: { tenantId, firstName, lastName: 'Client', company, ownerId } });
  const lead = await mkLead('Asha', execA.id, 'Asha Traders');
  const otherLead = await mkLead('Bela', execB.id, 'Bela Foods');
  const noCompany = await mkLead('Neg', execA.id, null);
  await prisma.docCase.create({ data: { tenantId, leadId: noCompany.id, createdBy: admin.id } });
  const opp = await prisma.opportunity.create({ data: { tenantId, leadId: lead.id, ownerId: execA.id, title: 'Asha deal', value: 100000 } });
  const otherOpp = await prisma.opportunity.create({ data: { tenantId, leadId: otherLead.id, ownerId: execB.id, title: 'Bela deal', value: 1000 } });
  return { tenantId, admin, execA, execB, viewer, lead, otherLead, noCompany, opp, otherOpp };
}

let A: Awaited<ReturnType<typeof mkOrg>>;
let B: Awaited<ReturnType<typeof mkOrg>>;

const create = (body: object = {}, token = A.admin.token) =>
  call('POST', '/invoices', token, { opportunityId: A.opp.id, amount: 100000, ...body });
const pay = (invoiceId: string, amount: unknown, body: object = {}, token = A.admin.token) =>
  call('POST', '/payments', token, { invoiceId, amount, status: 'RECEIVED', ...body });
const patchInv = (id: string, body: object, token = A.admin.token) => call('PATCH', `/invoices/${id}`, token, body);
const patchPay = (id: string, body: object, token = A.admin.token) => call('PATCH', `/payments/${id}`, token, body);
const sent = async (amount: unknown = 100000, body: object = {}) => {
  const r = await create({ amount, status: 'SENT', ...body });
  if (r.status !== 201) throw new Error(`could not create a sent invoice: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
};
/** What the API says this invoice is worth now. */
const state = async (id: string) => {
  const { body } = await call('GET', `/invoices/${id}`, A.admin.token);
  return `balance ${body.balance}, ${body.status}`;
};
const statuses = async (reqs: Array<Promise<{ status: number }>>) => (await Promise.all(reqs)).map(r => r.status).join(' ');
const received = async (invoiceId: string) => {
  const s = await prisma.payment.aggregate({ where: { invoiceId, status: 'RECEIVED', deletedAt: null }, _sum: { amount: true }, _count: true });
  return `${s._count} payment(s), ${(s._sum.amount ?? new Prisma.Decimal(0)).toFixed(2)} received`;
};
const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const log: object[] = [];
function tc(id: string, steps: string, expected: string, run: () => Promise<string>) {
  it(`${id} ${steps}`, async () => {
    let actual: string;
    try { actual = await run(); } catch (e) { actual = `error: ${(e as Error).message.split('\n')[0]}`; }
    log.push({ id, steps, expected, actual, pass: actual === expected });
    expect(actual).toBe(expected);
  }, 60_000);
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  A = await mkOrg();
  B = await mkOrg();
}, 120_000);

afterAll(async () => {
  if (process.env.BILLING_LOG) fs.writeFileSync(process.env.BILLING_LOG, JSON.stringify(log, null, 1));
  await new Promise<void>(r => server.close(() => r()));
  for (const tenantId of tenants) {
    const where = { tenantId };
    await prisma.session.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.invoice.deleteMany({ where });
    await prisma.pipeline.deleteMany({ where });
    await prisma.opportunity.deleteMany({ where });
    await prisma.docCase.deleteMany({ where });
    await prisma.contact.deleteMany({ where });
    await prisma.lead.deleteMany({ where });
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } });
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } });
    await prisma.role.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  }
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 120_000);

describe('Calculation', () => {
  tc('C-01', 'Create an invoice for 1,00,000', '201 DRAFT, total 100000.00, balance 100000.00', async () => {
    const { status, body } = await create();
    return `${status} ${body.status}, total ${Number(body.totalAmount).toFixed(2)}, balance ${body.balance}`;
  });
  tc('C-02', '3 × 333.33 = 999.99 with 18% tax', 'tax 180.00, total 1179.99', async () => {
    const { body } = await create({ amount: 999.99, taxPercentage: 18 });
    return `tax ${Number(body.taxAmount).toFixed(2)}, total ${Number(body.totalAmount).toFixed(2)}`;
  });
  tc('C-03', 'Tax that lands on half a paisa (2.50 at 1% and 100.50 at 1%) rounds up', 'tax 0.03 and 1.01', async () => {
    const a = await create({ amount: '2.50', taxPercentage: 1 }); const b = await create({ amount: '100.50', taxPercentage: 1 });
    return `tax ${Number(a.body.taxAmount).toFixed(2)} and ${Number(b.body.taxAmount).toFixed(2)}`;
  });
  tc('C-04', 'Send totalAmount: 1 and taxAmount: 0 from the client', 'server total 118.00', async () => {
    const { body } = await create({ amount: 100, taxPercentage: 18, totalAmount: 1, taxAmount: 0 });
    return `server total ${Number(body.totalAmount).toFixed(2)}`;
  });
  tc('C-05', 'Pay a 999.99 invoice in three parts of 333.33', 'balance 0.00, PAID', async () => {
    const id = await sent(999.99);
    for (let i = 0; i < 3; i++) await pay(id, 333.33);
    return state(id);
  });
  tc('C-06', 'Invoice for 0, -5, "12abc", 10.005, "" and 1e18', '400 400 400 400 400 400', () =>
    statuses([0, -5, '12abc', 10.005, '', 1e18].map(amount => create({ amount }))));
  tc('C-07', 'Discount above the amount, tax of -1, tax of 101, negative charges', '400 400 400 400', () =>
    statuses([{ discount: 100001 }, { taxPercentage: -1 }, { taxPercentage: 101 }, { otherCharges: -1 }].map(b => create(b))));
});

describe('Invoices', () => {
  tc('I-01', 'Bill a case whose company is not set, with no billing name', '400 Enter the billing name', async () => {
    const { status, body } = await create({ opportunityId: undefined, leadId: A.noCompany.id });
    return `${status} ${String(body.message).slice(0, 22)}`;
  });
  tc('I-02', 'Same case, typing "Company not set" as the billing name', '400', async () =>
    `${(await create({ opportunityId: undefined, leadId: A.noCompany.id, billingName: ' company NOT set ' })).status}`);
  tc('I-03', 'Same case, with the billing name "Neg Enterprises"', '201 Neg Enterprises', async () => {
    const { status, body } = await create({ opportunityId: undefined, leadId: A.noCompany.id, billingName: ' Neg Enterprises ' });
    return `${status} ${body.billingName}`;
  });
  tc('I-04', 'Bill the same client twice: both invoices hang off one deal record', '201 201, 1 deal record', async () => {
    const s = await statuses([1, 2].map(() => create({ opportunityId: undefined, leadId: A.noCompany.id, billingName: 'Neg Enterprises' })));
    return `${s}, ${await prisma.opportunity.count({ where: { leadId: A.noCompany.id } })} deal record`;
  });
  tc('I-05', 'Rename the client after sending: the invoice keeps the name it was sent with', 'Asha Traders', async () => {
    const id = await sent();
    await prisma.lead.update({ where: { id: A.lead.id }, data: { company: 'Renamed Ltd' } });
    const { body } = await call('GET', `/invoices/${id}`, A.admin.token);
    await prisma.lead.update({ where: { id: A.lead.id }, data: { company: 'Asha Traders' } });
    return String(body.billingName);
  });
  tc('I-06', '20 people save a new invoice at the same moment', '20 created, 20 different numbers', async () => {
    const rs = await Promise.all(Array.from({ length: 20 }, () => create()));
    return `${rs.filter(r => r.status === 201).length} created, ${new Set(rs.map(r => r.body.invoiceNumber)).size} different numbers`;
  });
  tc('I-07', 'Type an invoice number that is already used', '201 409', async () => {
    const invoiceNumber = `X-${uid().slice(0, 8)}`;
    return `${(await create({ invoiceNumber })).status} ${(await create({ invoiceNumber })).status}`;
  });
  tc('I-08', 'Double click on Save Invoice (same request twice at once)', '1 invoice stored', async () => {
    const idempotencyKey = uid();
    const rs = await Promise.all([create({ idempotencyKey }), create({ idempotencyKey })]);
    return `${new Set(rs.map(r => r.body.id)).size} invoice stored`;
  });
  tc('I-09', 'Edit a draft: amount 500, tax 18%', '200 total 590.00', async () => {
    const { body } = await create();
    const r = await patchInv(body.id, { amount: 500, taxPercentage: 18 });
    return `${r.status} total ${Number(r.body.totalAmount).toFixed(2)}`;
  });
  tc('I-10', 'Send a draft', '200 SENT', async () => {
    const { body } = await create();
    const r = await patchInv(body.id, { status: 'SENT' });
    return `${r.status} ${r.body.status}`;
  });
  tc('I-11', 'Change the amount of a sent invoice', '400, total still 100000.00', async () => {
    const id = await sent();
    const r = await patchInv(id, { amount: 1 });
    return `${r.status}, total still ${(await prisma.invoice.findUniqueOrThrow({ where: { id } })).totalAmount.toFixed(2)}`;
  });
  tc('I-12', 'Move the due date and add a note on a sent invoice', '200', async () =>
    `${(await patchInv(await sent(), { dueDate: daysFromNow(30), internalNotes: 'extended' })).status}`);
  tc('I-13', 'Cancel a sent invoice with no money on it', '200 CANCELLED', async () => {
    const r = await patchInv(await sent(), { status: 'CANCELLED' });
    return `${r.status} ${r.body.status}`;
  });
  tc('I-14', 'Cancel an invoice that holds 40,000', '400, balance 60000.00, PARTIALLY_PAID', async () => {
    const id = await sent(); await pay(id, 40000);
    return `${(await patchInv(id, { status: 'CANCELLED' })).status}, ${await state(id)}`;
  });
  tc('I-15', 'Mark an unpaid invoice Paid by hand (new, then existing)', '400 400', async () =>
    `${(await create({ status: 'PAID' })).status} ${(await patchInv(await sent(), { status: 'PAID' })).status}`);
  tc('I-16', 'Turn a sent invoice back to draft; reopen a cancelled one', '400 400', async () => {
    const a = await sent(); const b = await sent(); await patchInv(b, { status: 'CANCELLED' });
    return `${(await patchInv(a, { status: 'DRAFT' })).status} ${(await patchInv(b, { status: 'SENT' })).status}`;
  });
  tc('I-17', 'Delete a draft, then a sent invoice', '204 400', async () => {
    const d = (await create()).body.id;
    return `${(await call('DELETE', `/invoices/${d}`, A.admin.token)).status} ${(await call('DELETE', `/invoices/${await sent()}`, A.admin.token)).status}`;
  });
  tc('I-18', 'Due date before invoice date: on create, then on edit', '400 400', async () => {
    const { body } = await create({ invoiceDate: daysFromNow(0) });
    return `${(await create({ invoiceDate: daysFromNow(0), dueDate: daysFromNow(-1) })).status} ${(await patchInv(body.id, { dueDate: daysFromNow(-1) })).status}`;
  });
  tc('I-19', 'Invalid dates and non-text number', '400 400 400', async () => {
    const { body } = await create();
    return statuses([create({ invoiceDate: 'soon' }), patchInv(body.id, { dueDate: 'soon' }), create({ invoiceNumber: { a: 1 } })]);
  });
  tc('I-20', 'Unpaid invoice past its due date reads Overdue, and the Overdue filter finds it', 'OVERDUE, found by filter', async () => {
    const id = await sent(100, { invoiceDate: daysFromNow(-10), dueDate: daysFromNow(-3) });
    const { body } = await call('GET', `/invoices/${id}`, A.admin.token);
    const list = await call('GET', '/invoices?status=OVERDUE', A.admin.token);
    return `${body.status}, ${list.body.data.some((i: any) => i.id === id) ? 'found' : 'not found'} by filter`;
  });
  tc('I-21', 'Filter by Partly paid returns only part-paid invoices', 'found, all PARTIALLY_PAID', async () => {
    const id = await sent(); await pay(id, 10);
    const { data } = (await call('GET', '/invoices?status=PARTIALLY_PAID', A.admin.token)).body;
    return `${data.some((i: any) => i.id === id) ? 'found' : 'not found'}, ${data.every((i: any) => Number(i.balance) > 0 && i.status === 'PARTIALLY_PAID') ? 'all PARTIALLY_PAID' : 'mixed'}`;
  });
  /** A draft as the old code could leave it: written straight to the database. */
  const storedDraft = (data: Partial<Prisma.InvoiceUncheckedCreateInput> = {}) => prisma.invoice.create({ data: {
    tenantId: A.tenantId, opportunityId: A.opp.id, amount: 1000, totalAmount: 1000, status: 'DRAFT', ...data,
  } });
  tc('I-22', 'Send an old draft whose stored total is below zero', '400, still DRAFT -500.00', async () => {
    const { id } = await storedDraft({ discount: 1500, totalAmount: -500, billingName: 'Asha Traders' });
    const r = await patchInv(id, { status: 'SENT' });
    const row = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    await prisma.invoice.delete({ where: { id } });
    return `${r.status}, still ${row.status} ${row.totalAmount.toFixed(2)}`;
  });
  tc('I-23', 'After a hand-typed INV-999999999999999, automatic numbers never repeat', '201 201 409', async () => {
    const C = await mkOrg();
    const make = (body: object = {}) => create({ opportunityId: C.opp.id, ...body }, C.admin.token);
    return statuses([await make({ invoiceNumber: 'INV-999999999999999' }), await make(), await make()].map(r => Promise.resolve(r)));
  });
  tc('I-24', 'A date sent with a time and offset keeps the written day', '2026-03-10 due 2026-03-11', async () => {
    const { body } = await create({ invoiceDate: '2026-03-10T00:00:00+05:30', dueDate: '2026-03-11T00:00:00+05:30' });
    return `${String(body.invoiceDate).slice(0, 10)} due ${String(body.dueDate).slice(0, 10)}`;
  });
  tc('I-25', 'A refused status change is explained without status codes', '400 plain, 400 plain', async () => {
    const paid = await sent(); await pay(paid, 10);
    const done = await sent(); const p = await pay(done, 10); await patchPay(p.body.id, { status: 'REFUNDED' });
    const say = (r: { status: number; body: any }) =>
      `${r.status} ${/[A-Z]{4}|_/.test(r.body.message) ? r.body.message : 'plain'}`;
    return `${say(await patchInv(paid, { status: 'DRAFT' }))}, ${say(await patchPay(p.body.id, { status: 'RECEIVED' }))}`;
  });
  tc('I-26', 'Cancel while a cheque is pending', '400, SENT', async () => {
    const id = await sent(); await pay(id, 100, { status: 'PENDING' });
    const r = await patchInv(id, { status: 'CANCELLED' });
    return `${r.status}, ${(await prisma.invoice.findUniqueOrThrow({ where: { id } })).status}`;
  });
  tc('I-27', 'Send an old draft that has no billing name, for a client with no company', '400 Enter the billing name', async () => {
    const lead = await prisma.lead.create({ data: { tenantId: A.tenantId, firstName: 'No', lastName: 'Name', ownerId: A.execA.id } });
    const deal = await prisma.opportunity.create({ data: { tenantId: A.tenantId, leadId: lead.id, ownerId: A.execA.id, title: 'x', value: 1 } });
    const { id } = await storedDraft({ opportunityId: deal.id });
    const r = await patchInv(id, { status: 'SENT' });
    return `${r.status} ${String(r.body.message).slice(0, 22)}`;
  });
  tc('I-28', 'Send dueDate: null to clear the due date', '200 cleared', async () => {
    const r = await patchInv(await sent(100, { dueDate: daysFromNow(5) }), { dueDate: null });
    return `${r.status} ${r.body.dueDate === null ? 'cleared' : r.body.dueDate}`;
  });
  tc('I-29', 'Take another invoice number by editing, and by changing only the letter case', '409 409', async () => {
    const invoiceNumber = `Y-${uid().slice(0, 8)}`;
    await create({ invoiceNumber });
    const { body } = await create();
    return `${(await patchInv(body.id, { invoiceNumber })).status} ${(await create({ invoiceNumber: invoiceNumber.toLowerCase() })).status}`;
  });
  tc('I-30', 'Bill a deleted client, by deal and by client id, as Organization Admin', '404 404, 0 invoices', async () => {
    const C = await mkOrg();
    await prisma.lead.update({ where: { id: C.lead.id }, data: { deletedAt: new Date() } });
    const s = await statuses([{ opportunityId: C.opp.id }, { opportunityId: undefined, leadId: C.lead.id }].map(b => create(b, C.admin.token)));
    return `${s}, ${await prisma.invoice.count({ where: { tenantId: C.tenantId } })} invoices`;
  });
  tc('I-31', 'Send a draft whose amount someone else raised meanwhile; open it again and send',
    '409 This invoice was changed after you opened it. Close this and open it again., still DRAFT 1000000.00, then 200 SENT', async () => {
      const { body: seen } = await create();
      await patchInv(seen.id, { amount: 1000000 });
      const r = await patchInv(seen.id, { status: 'SENT', updatedAt: seen.updatedAt });
      const { body: now } = await call('GET', `/invoices/${seen.id}`, A.admin.token);
      const again = await patchInv(seen.id, { status: 'SENT', updatedAt: now.updatedAt });
      return `${r.status} ${r.body.message}, still ${now.status} ${Number(now.totalAmount).toFixed(2)}, then ${again.status} ${again.body.status}`;
    });
  tc('I-32', 'updatedAt that cannot be read; then a readable one with a note on a sent invoice', '400 400 400 400, then 200', async () => {
    const { body } = await create({ status: 'SENT' });
    const bad = await statuses(['soon', '', 5, null].map(updatedAt => patchInv(body.id, { internalNotes: 'x', updatedAt })));
    return `${bad}, then ${(await patchInv(body.id, { internalNotes: 'x', updatedAt: body.updatedAt })).status}`;
  });
  tc('I-33', 'Audit log of a first invoice (new deal) and of an edit',
    'OPPORTUNITY_CREATED Professional Services, INVOICE_CREATED names the deal, INVOICE_UPDATED '
    + '{"invoiceDate":"2026-03-10","dueDate":null,"taxPercentage":"0","discount":"0","otherCharges":"0"} > '
    + '{"invoiceDate":"2026-03-11","dueDate":"2026-03-20","taxPercentage":"18","discount":"5","otherCharges":"7"}', async () => {
      const C = await mkOrg();
      const { body } = await create({ opportunityId: undefined, leadId: C.noCompany.id, billingName: 'Neg Enterprises', invoiceDate: '2026-03-10' }, C.admin.token);
      await patchInv(body.id, { invoiceDate: '2026-03-11', dueDate: '2026-03-20', taxPercentage: 18, discount: 5, otherCharges: 7 }, C.admin.token);
      const entry = async (eventType: string, entityId: string) =>
        (await prisma.auditLog.findFirst({ where: { tenantId: C.tenantId, eventType, entityId } }))?.payload as any;
      const deal = await entry('OPPORTUNITY_CREATED', body.opportunityId);
      const made = await entry('INVOICE_CREATED', body.id);
      const edit = await entry('INVOICE_UPDATED', body.id);
      const part = (s: any) => JSON.stringify({
        invoiceDate: s.invoiceDate?.slice(0, 10), dueDate: s.dueDate?.slice(0, 10) ?? null,
        taxPercentage: s.taxPercentage, discount: s.discount, otherCharges: s.otherCharges,
      });
      return `OPPORTUNITY_CREATED ${deal?.leadId === C.noCompany.id ? deal.title : 'missing'}, `
        + `INVOICE_CREATED ${made.opportunityId === body.opportunityId ? 'names the deal' : 'without the deal'}, `
        + `INVOICE_UPDATED ${part(edit.previous)} > ${part(edit.new)}`;
    });
});

describe('Payments', () => {
  tc('P-01', '1,00,000 invoice: pay 40,000', '201, balance 60000.00, PARTIALLY_PAID', async () => {
    const id = await sent();
    return `${(await pay(id, 40000)).status}, ${await state(id)}`;
  });
  tc('P-02', 'Then pay 60,000', '201 201, balance 0.00, PAID', async () => {
    const id = await sent();
    return `${(await pay(id, 40000)).status} ${(await pay(id, 60000)).status}, ${await state(id)}`;
  });
  tc('P-03', 'Pay 0, -500, "12abc", 10.005', '400 400 400 400, balance 100000.00, SENT', async () => {
    const id = await sent();
    return `${await statuses([0, -500, '12abc', 10.005].map(a => pay(id, a)))}, ${await state(id)}`;
  });
  tc('P-04', 'Pay one paisa too much, then far too much', '400 400', async () => {
    const id = await sent();
    return `${(await pay(id, 100000.01)).status} ${(await pay(id, 150000)).status}`;
  });
  tc('P-05', 'Payment dated next week: on create, then by edit', '400 400', async () => {
    const id = await sent(); const p = await pay(id, 10);
    return `${(await pay(id, 10, { paidAt: daysFromNow(7) })).status} ${(await patchPay(p.body.id, { paidAt: daysFromNow(7) })).status}`;
  });
  tc('P-06', 'Refund a 1,00,000 payment in full', '200, balance 100000.00, SENT', async () => {
    const id = await sent(); const p = await pay(id, 100000);
    return `${(await patchPay(p.body.id, { status: 'REFUNDED' })).status}, ${await state(id)}`;
  });
  tc('P-07', 'Record a failed payment of 1,00,000', '201, balance 100000.00, SENT', async () => {
    const id = await sent();
    return `${(await pay(id, 100000, { status: 'FAILED' })).status}, ${await state(id)}`;
  });
  tc('P-08', 'Pending cheque of 40,000: not counted until marked received', 'balance 100000.00, SENT -> balance 60000.00, PARTIALLY_PAID', async () => {
    const id = await sent(); const p = await pay(id, 40000, { status: 'PENDING' });
    const before = await state(id); await patchPay(p.body.id, { status: 'RECEIVED' });
    return `${before} -> ${await state(id)}`;
  });
  tc('P-09', 'Two pending cheques of 60,000 on 1,00,000, both marked received', '200 400, balance 40000.00, PARTIALLY_PAID', async () => {
    const id = await sent();
    const [a, b] = [await pay(id, 60000, { status: 'PENDING' }), await pay(id, 60000, { status: 'PENDING' })];
    return `${(await patchPay(a.body.id, { status: 'RECEIVED' })).status} ${(await patchPay(b.body.id, { status: 'RECEIVED' })).status}, ${await state(id)}`;
  });
  tc('P-10', 'Edit a received 40,000 up to 9,00,000', '400, balance 60000.00, PARTIALLY_PAID', async () => {
    const id = await sent(); const p = await pay(id, 40000);
    return `${(await patchPay(p.body.id, { amount: 900000 })).status}, ${await state(id)}`;
  });
  tc('P-11', 'Correct a received 40,000 to 4,000', '200, balance 96000.00, PARTIALLY_PAID', async () => {
    const id = await sent(); const p = await pay(id, 40000);
    return `${(await patchPay(p.body.id, { amount: 4000 })).status}, ${await state(id)}`;
  });
  tc('P-12', 'Remove the only payment from a paid invoice', '204, balance 100000.00, SENT', async () => {
    const id = await sent(); const p = await pay(id, 100000);
    return `${(await call('DELETE', `/payments/${p.body.id}`, A.admin.token)).status}, ${await state(id)}`;
  });
  tc('P-13', 'Pay a draft, then a cancelled invoice', '400 400', async () => {
    const d = (await create()).body.id; const c = await sent(); await patchInv(c, { status: 'CANCELLED' });
    return `${(await pay(d, 10)).status} ${(await pay(c, 10)).status}`;
  });
  tc('P-14', 'Record a new payment that is already "Refunded"', '400', async () => `${(await pay(await sent(), 10, { status: 'REFUNDED' })).status}`);
  tc('P-15', 'Undo a refund; change the amount of a refunded payment', '400 400', async () => {
    const id = await sent(); const p = await pay(id, 100); await patchPay(p.body.id, { status: 'REFUNDED' });
    return `${(await patchPay(p.body.id, { status: 'RECEIVED' })).status} ${(await patchPay(p.body.id, { amount: 5 })).status}`;
  });
  tc('P-16', 'Editing a payment leaves an audit record of the old and new amount', '1 record, 40000 -> 4000', async () => {
    const id = await sent(); const p = await pay(id, 40000); await patchPay(p.body.id, { amount: 4000 });
    const rows = await prisma.auditLog.findMany({ where: { entityId: p.body.id, eventType: 'PAYMENT_UPDATED' } });
    const x = rows[0]?.payload as any;
    return `${rows.length} record, ${Number(x?.previous?.amount)} -> ${Number(x?.new?.amount)}`;
  });
  tc('P-17', 'The payment list names the invoice', 'INV number shown', async () => {
    const id = await sent(); const p = await pay(id, 10);
    const row = (await call('GET', `/payments?invoiceId=${id}`, A.admin.token)).body.data.find((x: any) => x.id === p.body.id);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    return row?.invoice?.invoiceNumber === inv.invoiceNumber ? 'INV number shown' : 'only an internal id';
  });
  tc('P-18', 'Delete a refunded payment', '400, still stored', async () => {
    const id = await sent(); const p = await pay(id, 100); await patchPay(p.body.id, { status: 'REFUNDED' });
    const r = await call('DELETE', `/payments/${p.body.id}`, A.admin.token);
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: p.body.id } });
    return `${r.status}, ${row.deletedAt ? 'deleted' : 'still stored'}`;
  });
  tc('P-19', 'An old received payment below zero can be marked refunded and stays on record', '200, balance 40.00, still stored', async () => {
    const id = await sent(100); await pay(id, 60);
    const old = await prisma.payment.create({ data: { tenantId: A.tenantId, invoiceId: id, amount: -10, status: 'RECEIVED' } });
    const r = await patchPay(old.id, { status: 'REFUNDED' });
    const after = await state(id);
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: old.id } });
    // Removed again: the Books cases compare real money only.
    await prisma.payment.delete({ where: { id: old.id } });
    return `${r.status}, ${after.split(',')[0]}, ${row.deletedAt ? 'deleted' : 'still stored'}`;
  });
  tc('P-20', 'An invoice with no stored billing name is named the same on both screens, and nothing else of the client', 'Asha Traders, Asha Traders, only id/invoiceNumber/billingName', async () => {
    const id = await sent(); const p = await pay(id, 10);
    await prisma.invoice.update({ where: { id }, data: { billingName: null } });
    const row = (await call('GET', `/payments?invoiceId=${id}`, A.admin.token)).body.data.find((x: any) => x.id === p.body.id);
    const one = (await call('GET', `/payments/${p.body.id}`, A.admin.token)).body;
    const inv = (await call('GET', '/invoices', A.admin.token)).body.data.find((x: any) => x.id === id);
    const keys = Object.keys(one.invoice).join('/');
    return `${row.invoice.billingName}, ${inv.billingName}, only ${keys}`;
  });
});

describe('Safety', () => {
  tc('S-01', 'Double click on Record Payment (same request twice at once)', '1 payment(s), 100.00 received', async () => {
    const id = await sent(); const idempotencyKey = uid();
    await Promise.all([pay(id, 100, { idempotencyKey }), pay(id, 100, { idempotencyKey })]);
    return received(id);
  });
  tc('S-02', 'Same request sent again later returns the first payment', 'same payment, 1 payment(s), 100.00 received', async () => {
    const id = await sent(); const idempotencyKey = uid();
    const [a, b] = [await pay(id, 100, { idempotencyKey }), await pay(id, 100, { idempotencyKey })];
    return `${a.body.id === b.body.id ? 'same' : 'different'} payment, ${await received(id)}`;
  });
  tc('S-03', 'Page refresh, same UTR entered again as a new request', '201 409, 1 payment(s), 100.00 received', async () => {
    const id = await sent(); const referenceNumber = `UTR${uid().slice(0, 8)}`;
    const s = `${(await pay(id, 100, { referenceNumber })).status} ${(await pay(id, 100, { referenceNumber })).status}`;
    return `${s}, ${await received(id)}`;
  });
  tc('S-04', 'Reuse one request key for a different amount', '201 409', async () => {
    const id = await sent(); const idempotencyKey = uid();
    return `${(await pay(id, 100, { idempotencyKey })).status} ${(await pay(id, 200, { idempotencyKey })).status}`;
  });
  tc('S-05', 'Two people each record 60,000 on 1,00,000 at once', '1 payment(s), 60000.00 received', async () => {
    const id = await sent();
    await Promise.all([pay(id, 60000), pay(id, 60000)]);
    return received(id);
  });
  tc('S-06', 'Ten people each record 10,000 at once', '10 payment(s), 100000.00 received; balance 0.00, PAID', async () => {
    const id = await sent();
    await Promise.all(Array.from({ length: 10 }, () => pay(id, 10000)));
    return `${await received(id)}; ${await state(id)}`;
  });
  tc('S-07', 'Cancel and pay at the same moment, five times', 'no cancelled invoice holds money', async () => {
    let bad = 0;
    for (let i = 0; i < 5; i++) {
      const id = await sent();
      await Promise.all([patchInv(id, { status: 'CANCELLED' }), pay(id, 100)]);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } });
      if (inv.status === 'CANCELLED' && inv.payments.some(p => p.status === 'RECEIVED')) bad++;
    }
    return bad ? `${bad} cancelled invoices hold money` : 'no cancelled invoice holds money';
  });
  tc('S-08', 'One payment request key used on two invoices at once', '201 409', async () => {
    const ids = [await sent(), await sent()]; const idempotencyKey = uid();
    const rs = await Promise.all(ids.map(id => pay(id, 100, { idempotencyKey })));
    return rs.map(r => r.status).sort().join(' ');
  });
  tc('S-09', 'Reuse an invoice request key for a different amount', '201 409', async () => {
    const idempotencyKey = uid();
    return `${(await create({ idempotencyKey })).status} ${(await create({ idempotencyKey, amount: 5 })).status}`;
  });
  /** Status of each save, whether the first two ids match, and how many invoices hold the key. */
  const resave = async (first: object, changes: object[]) => {
    const body = { idempotencyKey: uid(), ...first };
    const a = await create(body); const b = await create(body);
    const rest = await statuses(changes.map(c => create({ ...body, ...c })).map(async r => r));
    const n = await prisma.invoice.count({ where: { tenantId: A.tenantId, idempotencyKey: body.idempotencyKey } });
    return `${a.status} ${b.status} ${a.body.id === b.body.id ? 'same' : 'different'}, changed ${rest}, ${n} stored`;
  };
  tc('S-10', 'Save again with the same key after changing the invoice', '201 201 same, changed 409 409 409 409 409 409 409 409, 1 stored', () =>
    resave(
      { amount: '1000.00', taxPercentage: 18, discount: 10, status: 'DRAFT', billingName: 'Asha Traders', invoiceDate: daysFromNow(0), dueDate: daysFromNow(5), invoiceNotes: 'a' },
      [{ taxPercentage: 5 }, { status: 'SENT' }, { discount: undefined }, { billingName: 'Other' }, { dueDate: daysFromNow(6) },
        { invoiceNotes: 'b' }, { invoiceNumber: `Z-${uid().slice(0, 8)}` }, { paymentTerms: 'Net 30' }],
    ));
  tc('S-11', 'Save again with the same key after changing the payment', 'same, changed 409 409 409 409 409, 1 payment(s), 100.00 received', async () => {
    const id = await sent();
    const body = { idempotencyKey: uid(), method: 'CASH', referenceNumber: 'R1', notes: 'a', paidAt: daysFromNow(-1) };
    const a = await pay(id, '100.00', body); const b = await pay(id, 100, body);
    const changed: number[] = [];
    for (const c of [{ method: 'UPI' }, { referenceNumber: 'R2' }, { paidAt: daysFromNow(-2) }, { status: 'PENDING' }, { notes: 'b' }]) {
      changed.push((await pay(id, 100, { ...body, ...c })).status);
    }
    return `${a.body.id && a.body.id === b.body.id ? 'same' : 'different'}, changed ${changed.join(' ')}, ${await received(id)}`;
  });
});

describe('Access', () => {
  const endpoints = (invoiceId: string, paymentId: string): Array<[string, string, object?]> => [
    ['GET', '/invoices'], ['GET', `/invoices/${invoiceId}`], ['POST', '/invoices', { opportunityId: A.opp.id, amount: 1 }],
    ['PATCH', `/invoices/${invoiceId}`, { internalNotes: 'x' }], ['DELETE', `/invoices/${invoiceId}`],
    ['GET', '/payments'], ['GET', `/payments/${paymentId}`], ['POST', '/payments', { invoiceId, amount: 1 }],
    ['PATCH', `/payments/${paymentId}`, { notes: 'x' }], ['DELETE', `/payments/${paymentId}`],
  ];
  let inv: string; let payment: string;
  beforeAll(async () => { inv = (await create({ status: 'SENT' })).body.id; payment = (await pay(inv, 100)).body.id; });
  const all = async (token?: string) => {
    const out: number[] = [];
    for (const [m, p, b] of endpoints(inv, payment)) out.push((await call(m, p, token, b)).status);
    return out.join(' ');
  };

  tc('A-01', 'All 10 calls without signing in', Array(10).fill(401).join(' '), () => all());
  tc('A-02', 'All 10 calls with a client portal token', Array(10).fill(401).join(' '), () => all(crypto.randomBytes(32).toString('hex')));
  for (const [i, [name, slugs]] of [...Object.entries(PRESET_ROLES), ['Documentation Executive', ['lead:view', 'doc:view']] as [string, string[]]].entries()) {
    tc(`A-03${String.fromCharCode(97 + i)}`, `All 10 calls as ${name} (no billing permission)`, Array(10).fill(403).join(' '), async () =>
      all((await mkUser(A.tenantId, 'preset', await mkRole(A.tenantId, name, slugs))).token));
  }
  tc('A-04', 'All 10 calls with view permission only', '200 200 403 403 403 200 200 403 403 403', async () => {
    // The viewer owns no leads, so give it the one these records belong to.
    await prisma.lead.update({ where: { id: A.lead.id }, data: { ownerId: A.viewer.id } });
    try { return await all(A.viewer.token); }
    finally { await prisma.lead.update({ where: { id: A.lead.id }, data: { ownerId: A.execA.id } }); }
  });
  tc('A-05', "Organisation B's admin on organisation A's records", 'reads 404 404, writes 404 404 404 404 404 404, lists empty', async () => {
    const t = B.admin.token;
    const reads = await statuses([call('GET', `/invoices/${inv}`, t), call('GET', `/payments/${payment}`, t)]);
    const writes = await statuses([
      patchInv(inv, { internalNotes: 'x' }, t), call('DELETE', `/invoices/${inv}`, t), patchPay(payment, { notes: 'x' }, t),
      call('DELETE', `/payments/${payment}`, t), pay(inv, 1, {}, t), create({}, t),
    ]);
    const lists = [await call('GET', '/invoices', t), await call('GET', '/payments', t)];
    return `reads ${reads}, writes ${writes}, lists ${lists.every(l => l.body.total === 0) ? 'empty' : 'LEAK'}`;
  });
  tc('A-06', "Bill organisation A's client from organisation B by client id", '404', async () =>
    `${(await create({ opportunityId: undefined, leadId: A.lead.id }, B.admin.token)).status}`);
  tc('A-07', "Executive B on Executive A's client", 'reads 404, bill 404, pay 404, list hides it', async () => {
    const t = A.execB.token;
    const list = (await call('GET', '/invoices', t)).body.data;
    return `reads ${(await call('GET', `/invoices/${inv}`, t)).status}, bill ${(await create({ opportunityId: undefined, leadId: A.lead.id }, t)).status}, ` +
      `pay ${(await pay(inv, 1, {}, t)).status}, list ${list.some((i: any) => i.id === inv) ? 'SHOWS' : 'hides'} it`;
  });
  tc('A-08', 'Executive A on their own client', 'read 200, bill 201, pay 201', async () => {
    const t = A.execA.token;
    return `read ${(await call('GET', `/invoices/${inv}`, t)).status}, bill ${(await create({ opportunityId: undefined, leadId: A.lead.id }, t)).status}, pay ${(await pay(inv, 1, {}, t)).status}`;
  });
});

describe('Books', () => {
  tc('B-01', 'Every invoice made above: balance worked out in SQL equals the balance the API shows', 'all match', async () => {
    const { data } = (await call('GET', '/invoices', A.admin.token)).body;
    const rows = await prisma.$queryRaw<Array<{ id: string; balance: string }>>`
      SELECT i.id, (i."totalAmount"
        - COALESCE(SUM(p.amount) FILTER (WHERE p.status IN ('RECEIVED', 'REFUNDED')), 0)
        + COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'REFUNDED'), 0))::text AS balance
      FROM "Invoice" i LEFT JOIN "Payment" p ON p."invoiceId" = i.id AND p."deletedAt" IS NULL
      WHERE i."tenantId" = ${A.tenantId}::uuid AND i."deletedAt" IS NULL GROUP BY i.id`;
    const db = new Map(rows.map(r => [r.id, r.balance]));
    const wrong = data.filter((i: any) => db.get(i.id) !== i.balance).length;
    if (!data.length || data.length !== rows.length) return `${data.length} shown, ${rows.length} stored`;
    return wrong ? `${wrong} of ${data.length} differ` : 'all match';
  });
  tc('B-02', 'No invoice made above has a balance below zero in the database', '0 below zero', async () => {
    const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM "Invoice" i WHERE i."tenantId" = ${A.tenantId}::uuid AND i."deletedAt" IS NULL AND i."totalAmount" <
        (SELECT COALESCE(SUM(p.amount), 0) FROM "Payment" p WHERE p."invoiceId" = i.id AND p.status = 'RECEIVED' AND p."deletedAt" IS NULL)`;
    return `${n} below zero`;
  });

  /** Four clients in the recycle bin, each with a contact: a deal, a deleted deal, a deleted case, nothing. */
  const binned = async () => {
    const C = await mkOrg();
    const deletedAt = new Date(Date.now() - 30 * 86_400_000);
    const free = await prisma.lead.create({ data: { tenantId: C.tenantId, firstName: 'Free', lastName: 'Client', ownerId: C.execA.id } });
    await prisma.opportunity.update({ where: { id: C.otherOpp.id }, data: { deletedAt } });
    await prisma.docCase.updateMany({ where: { leadId: C.noCompany.id }, data: { deletedAt } });
    const ids = [C.lead.id, C.otherLead.id, C.noCompany.id, free.id];
    for (const leadId of ids) await prisma.contact.create({ data: { tenantId: C.tenantId, leadId, firstName: 'C', lastName: 'C' } });
    await prisma.lead.updateMany({ where: { id: { in: ids } }, data: { deletedAt } });
    const left = async () => `${await prisma.lead.count({ where: { id: { in: ids } } })} clients and `
      + `${await prisma.contact.count({ where: { leadId: { in: ids }, deletedAt: null } })} contacts left`;
    return { C, ids, free, left };
  };
  tc('B-03', 'Nightly recycle bin clean-up with billed clients in it', 'ran, 3 clients and 3 contacts left', async () => {
    const { left } = await binned();
    const { lead } = await new RecycleBinCleanupService(appPrisma as any).purgeExpired();
    return `${lead! >= 1 ? 'ran' : 'FAILED'}, ${await left()}`;
  });
  tc('B-04', 'Permanently delete four clients at once, three of them with a deal or a case', '200 count 1, 3 clients and 3 contacts left', async () => {
    const { C, ids, left } = await binned();
    const r = await call('POST', '/leads/bulk-permanent-delete', C.admin.token, { ids });
    return `${r.status} count ${r.body.data?.count}, ${await left()}`;
  });
  tc('B-05', 'Permanently delete the same four one by one', '400 400 400 204, 3 clients and 3 contacts left, plain sentence', async () => {
    const { C, ids, left } = await binned();
    const rs = [];
    for (const id of ids) rs.push(await call('DELETE', `/leads/${id}/permanent`, C.admin.token));
    const plain = rs[0]!.body?.message === 'This client has a deal, an invoice or a documentation case, so it cannot be deleted permanently.';
    return `${rs.map(r => r.status).join(' ')}, ${await left()}, ${plain ? 'plain sentence' : rs[0]!.body?.message}`;
  });
  tc('B-06', 'The billing check lists payments on a deleted invoice, a pending payment of 0 and a repeated number',
    'deleted: refunded; pending 0: failed; cancelled twin: no action; sent twin: reissue', async () => {
      const C = await mkOrg();
      const inv = (data: object) => prisma.invoice.create({ data: {
        tenantId: C.tenantId, opportunityId: C.opp.id, amount: 100, totalAmount: 100, status: 'SENT', ...data,
      } });
      const payment = (invoiceId: string, data: object) => prisma.payment.create({ data: { tenantId: C.tenantId, invoiceId, amount: 100, method: 'CASH', ...data } });
      const gone = await inv({ deletedAt: new Date() });
      const p = await payment(gone.id, { status: 'RECEIVED' });
      const zero = await inv({});
      await payment(zero.id, { status: 'PENDING', amount: 0 });
      const twins = [await inv({ invoiceNumber: 'T-1', status: 'CANCELLED' }), await inv({ invoiceNumber: 't-1' })];
      const rows = await prisma.$queryRawUnsafe<Array<{ invoice_id: string; problem: string; proposed_correction: string }>>(
        fs.readFileSync('scripts/billing-check.sql', 'utf8'));
      const fix = (id: string, problem: RegExp) =>
        rows.filter(r => r.invoice_id === id && problem.test(r.problem)).map(r => r.proposed_correction).join(' | ');
      const says = (text: string, pattern: RegExp, word: string) => pattern.test(text) ? word : `"${text}"`;
      return `deleted: ${says(fix(gone.id, new RegExp(`^Payment ${p.id} .*deleted invoice`)), /mark this entry as refunded/, 'refunded')}; `
        + `pending 0: ${says(fix(zero.id, /amount of/), /mark this entry as failed/, 'failed')}; `
        + `cancelled twin: ${says(fix(twins[0]!.id, /more than once/), /^No action needed/, 'no action')}; `
        + `sent twin: ${says(fix(twins[1]!.id, /more than once/), /^Renumber the drafts; cancel and reissue/, 'reissue')}`;
    });
});
