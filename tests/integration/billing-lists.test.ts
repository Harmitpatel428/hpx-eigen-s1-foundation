/**
 * The invoice and payment lists in pieces, and the invoices a payment can be recorded against
 * (HTTP integration: real app, real PostgreSQL, no mocks).
 *
 * The rule under test: the pieces put together are the whole list, in the same order, for the same person.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, Prisma, UserStatus, ScopeType, InvoiceStatus, PaymentStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
let server: http.Server;
let baseUrl: string;
const tenants: string[] = [];

async function get(path: string, token: string) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() as any };
}
/** Every piece of a list, one after another. */
async function pieces(path: string, limit: number, token: string, between: (n: number) => Promise<unknown> = async () => undefined) {
  const rows: any[] = [];
  let after: string | null = null, asked = 0;
  do {
    const r = await get(`${path}?limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ''}`, token);
    expect(r.status).toBe(200);
    expect(r.body.data.length).toBeLessThanOrEqual(limit);
    rows.push(...r.body.data);
    after = r.body.next;
    await between(++asked);
  } while (after && asked < 50);
  return { rows, asked };
}

async function mkUser(tenantId: string, label: string, isSystem: boolean, slugs = ['invoice:view', 'payment:view', 'lead:view']) {
  const role = await prisma.role.create({ data: { tenantId, name: isSystem ? 'Organization Admin' : label, isSystem } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  const u = await prisma.user.create({ data: {
    id: uid(), tenantId, email: `${label}-${uid().slice(0, 8)}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, firstName: label,
  } });
  await prisma.userRole.create({ data: { userId: u.id, roleId: role.id, scopeType: isSystem ? ScopeType.ORGANIZATION : ScopeType.OWN } });
  const sessionId = uid();
  await prisma.session.create({ data: {
    id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
    ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
  } });
  return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
}

const day = (back: number) => new Date(Date.UTC(2026, 11, 1) - back * 86_400_000);

/** One firm: an admin, a person who owns every second client, and an invoice of every kind for each of the two owners. */
async function mkFirm() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `lists-${tenantId.slice(0, 8)}` } });
  const admin = await mkUser(tenantId, 'admin', true), exec = await mkUser(tenantId, 'exec', false);
  let n = 0;
  const invoice = async (ownerId: string, status: InvoiceStatus, total: string, paid: Array<[PaymentStatus, string, boolean?]>, more: Partial<Prisma.InvoiceUncheckedCreateInput> = {}) => {
    n++;
    const lead = await prisma.lead.create({ data: {
      tenantId, ownerId, firstName: 'Asha', lastName: `Client ${n}`, company: n % 5 ? `Company ${n}` : null, email: `client${n}@secret.test`, phone: `98250${String(n).padStart(5, '0')}`,
    } });
    const contact = await prisma.contact.create({ data: { tenantId, firstName: 'Con', lastName: `Tact ${n}`, email: `contact${n}@secret.test`, phone: '9999999999' } });
    const deal = await prisma.opportunity.create({ data: { tenantId, leadId: lead.id, contactId: contact.id, ownerId, title: `Deal ${n}`, value: 1 } });
    return prisma.invoice.create({ data: {
      tenantId, opportunityId: deal.id, invoiceNumber: `INV-${String(n).padStart(6, '0')}`, amount: total, taxPercentage: 0, discount: 0, otherCharges: 0, taxAmount: 0, totalAmount: total, status,
      // Two and two are made at the same moment.
      createdAt: day(Math.floor(n / 2)), invoiceDate: day(40), ...more,
      payments: { create: paid.map(([state, amount, deleted], i) => ({ tenantId, amount, status: state, method: 'CASH', createdAt: day(Math.floor((n + i) / 3)), deletedAt: deleted ? new Date() : null })) },
    } });
  };
  for (const owner of [admin.id, exec.id]) {
    await invoice(owner, 'DRAFT', '100.00', []);
    await invoice(owner, 'SENT', '100.00', [], { billingName: 'Printed Name' });
    await invoice(owner, 'SENT', '100.10', [['RECEIVED', '100.00'], ['RECEIVED', '0.05'], ['PENDING', '0.05']]);
    await invoice(owner, 'SENT', '100.10', [['RECEIVED', '100.00'], ['RECEIVED', '0.10']]);
    await invoice(owner, 'SENT', '500.00', [['RECEIVED', '500.00', true]], { dueDate: day(400) });
    await invoice(owner, 'SENT', '500.00', [['REFUNDED', '500.00'], ['FAILED', '20.00'], ['CANCELLED', '30.00']], { dueDate: new Date(Date.UTC(2999, 0, 1)) });
    await invoice(owner, 'CANCELLED', '700.00', []);
    await invoice(owner, 'SENT', '0.00', []);
    await invoice(owner, 'SENT', '50.00', [['RECEIVED', '80.00']]);
    // Rows from before the rules: a stored status that payments have overtaken, and a draft that was paid.
    await invoice(owner, 'PAID', '900.00', [['RECEIVED', '100.00']]);
    await invoice(owner, 'OVERDUE', '900.00', [['RECEIVED', '900.00']]);
    await invoice(owner, 'DRAFT', '900.00', [['RECEIVED', '100.00']]);
    await invoice(owner, 'SENT', '40.00', [], { deletedAt: new Date() });
  }
  return { tenantId, admin, exec, invoice };
}

let A: Awaited<ReturnType<typeof mkFirm>>;
let B: Awaited<ReturnType<typeof mkFirm>>;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  A = await mkFirm();
  B = await mkFirm();
});

afterAll(async () => {
  for (const tenantId of tenants) {
    const where = { tenantId };
    await prisma.payment.deleteMany({ where });
    await prisma.invoice.deleteMany({ where });
    await prisma.opportunity.deleteMany({ where });
    await prisma.contact.deleteMany({ where });
    await prisma.lead.deleteMany({ where });
    await prisma.session.deleteMany({ where });
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } });
    await prisma.user.deleteMany({ where });
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } });
    await prisma.role.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await appPrisma.$disconnect();
});

const ids = (rows: any[]) => rows.map(r => r.id);

describe.each(['/invoices', '/payments'])('%s in pieces', (path) => {
  it.each([1, 2, 3, 7, 200])('pieces of %i put together are the whole list, nothing twice, nothing missing', async (limit) => {
    for (const who of [A.admin, A.exec]) {
      const whole = (await get(path, who.token)).body.data;
      expect(whole.length).toBeGreaterThan(9);
      const { rows, asked } = await pieces(path, limit, who.token);
      expect(ids(rows).sort()).toEqual(ids(whole).sort());
      expect(asked).toBe(Math.ceil(whole.length / limit));
      expect(rows.map(r => r.createdAt)).toEqual(whole.map((r: any) => r.createdAt));
    }
  });

  it('the money, status and names of a piece are those of the whole list', async () => {
    const whole = new Map<string, any>((await get(path, A.admin.token)).body.data.map((r: any) => [r.id, r]));
    for (const row of (await pieces(path, 5, A.admin.token)).rows) {
      const { opportunity, ...plain } = row, { opportunity: _full, ...expected } = whole.get(row.id);
      expect(plain).toEqual(expected);
    }
  });

  it('a person sees only their own clients, and another firm\'s mark leads nowhere else', async () => {
    const own = ids((await get(path, A.exec.token)).body.data), all = ids((await get(path, A.admin.token)).body.data);
    expect(own.length).toBeLessThan(all.length);
    const mark = (await get(`${path}?limit=1`, B.admin.token)).body.next;
    const rows = (await get(`${path}?limit=200&after=${encodeURIComponent(mark)}`, A.exec.token)).body.data;
    expect(ids(rows).every(id => own.includes(id))).toBe(true);
  });

  it.each(['limit=0', 'limit=201', 'limit=1.5', 'limit=abc', 'limit=', 'limit=-1', 'limit=5&limit=6', 'limit=5&after=x', 'limit=5&after=', 'limit=5&after=2026-12-01T00:00:00.000Z',
    'limit=5&after=2026-12-01T00:00:00.000Z_nope', 'limit=5&after=9999999-12-01_00000000-0000-4000-8000-000000000000', 'limit=5&after=a&after=b'])('?%s is refused with 400', async (query) => {
    expect((await get(`${path}?${query}`, A.admin.token)).status).toBe(400);
  });

  it('the last piece says so, also when it is exactly full', async () => {
    const count = (await get(path, A.exec.token)).body.data.length;
    expect((await get(`${path}?limit=${count}`, A.exec.token)).body.next).toBeNull();
    expect((await get(`${path}?limit=${count - 1}`, A.exec.token)).body.next).toEqual(expect.any(String));
  });
});

describe('/invoices in pieces', () => {
  it('sends of the client only what the page and the PDF print', async () => {
    const r = await get('/invoices?limit=200', A.admin.token);
    for (const row of r.body.data) {
      expect(Object.keys(row.opportunity).sort()).toEqual(['contact', 'lead', 'title']);
      expect(Object.keys(row.opportunity.lead).sort()).toEqual(['company', 'firstName', 'lastName']);
      expect(Object.keys(row.opportunity.contact).sort()).toEqual(['company', 'firstName', 'lastName']);
      expect(row).not.toHaveProperty('payments');
    }
    expect(JSON.stringify(r.body)).not.toContain('secret.test');
  });

  it('an invoice made or deleted while the list is read moves no other row', async () => {
    const before = ids((await get('/invoices', A.exec.token)).body.data);
    let made = '', gone = '';
    const { rows } = await pieces('/invoices', 3, A.exec.token, async (n) => {
      if (n === 1) made = (await A.invoice(A.exec.id, 'SENT', '1.00', [], { createdAt: new Date() })).id;
      // The very row the next piece starts after.
      if (n === 2) { gone = before[5]!; await prisma.invoice.update({ where: { id: gone }, data: { deletedAt: new Date() } }); }
    });
    expect(ids(rows)).toEqual(before);
    await prisma.invoice.update({ where: { id: gone }, data: { deletedAt: null } });
    await prisma.invoice.delete({ where: { id: made } });
  });
});

describe('/invoices?owing=true', () => {
  const FIELDS = ['balance', 'billingName', 'id', 'invoiceNumber', 'paidAmount', 'status', 'totalAmount'];

  it('is every invoice a payment can be recorded against, with the same money as the whole list', async () => {
    for (const who of [A.admin, A.exec, B.admin]) {
      const whole = (await get('/invoices', who.token)).body.data;
      const expected = whole
        .filter((i: any) => ['SENT', 'PARTIALLY_PAID', 'OVERDUE'].includes(i.status) && Number(i.balance) > 0)
        .map((i: any) => Object.fromEntries(FIELDS.map(f => [f, i[f]])));
      expect(expected.length).toBeGreaterThan(5);
      const r = await get('/invoices?owing=true', who.token);
      expect(r.status).toBe(200);
      const byId = (rows: any[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
      expect(byId(r.body.data)).toEqual(byId(expected));
      // Newest first, as before.
      expect(r.body.data.map((i: any) => whole.find((w: any) => w.id === i.id).createdAt)).toEqual(expected.map((i: any) => whole.find((w: any) => w.id === i.id).createdAt));
    }
  });

  it('without invoice:view it is refused like the list', async () => {
    const { token } = await mkUser(B.tenantId, 'payments only', false, ['payment:view', 'lead:view']);
    expect((await get('/invoices?owing=true', token)).status).toBe(403);
    expect((await get('/invoices?limit=5', token)).status).toBe(403);
    expect((await get('/payments?limit=5', token)).status).toBe(200);
  });
});
