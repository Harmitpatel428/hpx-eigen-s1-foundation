/**
 * Opportunities and invoices follow the shared lead filter (HTTP integration: real app, PostgreSQL, no mocks).
 *
 * Both embed the parent lead's PII (opportunity.lead {firstName,lastName,company}; invoice list
 * opportunity.lead + contact rows), so for callers who are NOT Organization Admin a row is visible
 * and addressable only while its parent lead passes the caller's lead filter, AND-composed with the
 * existing scope — whatever scope the opportunity:* / invoice:* role was granted at.
 * Organization Admin keeps the existing model.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
const pw = bcryptjs.hashSync('Password1!', 4);
let server: http.Server;
let baseUrl: string;
const tenants: string[] = [];
const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.13`; };

async function call(method: string, path: string, token: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}`, ...extra, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
const ids = (r: { body: any }) => ((r.body?.data ?? []) as any[]).map(x => x.id as string).sort();

const PERMS = [
  'opportunity:view', 'opportunity:create', 'opportunity:edit', 'opportunity:delete',
  'invoice:view', 'invoice:create', 'invoice:edit', 'invoice:delete', 'lead:view',
  'payment:view', 'payment:create', 'payment:edit', 'payment:delete',
  'activity:view', 'activity:create', 'activity:edit', 'activity:delete',
];

async function mkWorld() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `opp-inv-scope-${tenantId.slice(0, 8)}` } });
  const mkRole = async (name: string, isSystem = false) => {
    const r = await prisma.role.create({ data: { tenantId, name, isSystem } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: PERMS } } });
    if (perms.length !== PERMS.length) throw new Error(`missing perms for ${name}`);
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    return r.id;
  };
  const adminRole = await mkRole('Organization Admin', true);
  // Non-admin granted opportunity:* / invoice:* at ORGANIZATION scope: the widest a role can be assigned.
  const execRole = await mkRole('Sales Executive');
  const mkUser = async (label: string, roleId: string) => {
    const u = await prisma.user.create({ data: {
      id: uid(), tenantId, email: `${label}-${uid().slice(0, 6)}@test.invalid`, password: pw, status: UserStatus.ACTIVE, firstName: label,
    } });
    await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType: ScopeType.ORGANIZATION } });
    const sessionId = uid();
    await prisma.session.create({ data: {
      id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
  };
  const admin = await mkUser('admin', adminRole);
  const exA = await mkUser('exA', execRole);
  const exB = await mkUser('exB', execRole);
  const mkLead = (tag: string, ownerId: string) => prisma.lead.create({ data: {
    tenantId, firstName: tag, lastName: 'Oilead', company: `${tag} Co`, email: `${tag}-${uid().slice(0, 6)}@oi.invalid`, ownerId,
  } });
  const LA = await mkLead('LA', exA.id);
  const LB = await mkLead('LB', exB.id);
  const mkOpp = async (title: string, leadId: string, ownerId: string) => {
    const o = await prisma.opportunity.create({ data: { tenantId, leadId, ownerId, title, value: 1000 } });
    await prisma.pipeline.create({ data: { tenantId, opportunityId: o.id, stage: 'PROSPECTING' } });
    return o;
  };
  const oA = await mkOpp('oA', LA.id, exA.id);
  const oB = await mkOpp('oB', LB.id, exB.id);
  // Owned by exA but on exB's lead: the lead decides (AND), opportunity ownership does not widen it.
  const oX = await mkOpp('oX', LB.id, exA.id);
  const mkInv = (n: string, opportunityId: string) => prisma.invoice.create({ data: {
    tenantId, opportunityId, invoiceNumber: n, amount: 100, totalAmount: 100,
  } });
  const iA = await mkInv('iA', oA.id);
  const iB = await mkInv('iB', oB.id);
  return { tenantId, admin, exA, exB, LA, LB, oA, oB, oX, iA, iB };
}

let W: Awaited<ReturnType<typeof mkWorld>>;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  W = await mkWorld();
}, 120_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const tenantId of tenants) {
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.payment.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.activity.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.pipeline.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.opportunity.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.contact.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.department.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 120_000);

describe('I-1 opportunities — non-admin (opportunity:* at ORGANIZATION)', () => {
  it('list shows only opportunities on own leads; total matches', async () => {
    const r = await call('GET', '/opportunities?pageSize=200', W.exA.token);
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([W.oA.id]);
    expect(r.body.total).toBe(1);
    const won = await call('GET', '/opportunities?pageSize=200&stage=PROSPECTING', W.exA.token);
    expect([ids(won), won.body.total]).toEqual([[W.oA.id], 1]);
  });

  it('GET /:id on another user\'s lead → 404 (also when exA owns the opportunity itself)', async () => {
    for (const o of [W.oB, W.oX]) expect((await call('GET', `/opportunities/${o.id}`, W.exA.token)).status).toBe(404);
  });

  it('every id-addressed write on a foreign-lead opportunity → 404, row unchanged', async () => {
    for (const o of [W.oB, W.oX]) {
      const before = await prisma.opportunity.findUnique({ where: { id: o.id } });
      expect((await call('PUT', `/opportunities/${o.id}`, W.exA.token, { title: 'Hacked' })).status).toBe(404);
      expect((await call('PUT', `/opportunities/${o.id}/stage`, W.exA.token, { stage: 'QUALIFICATION' })).status).toBe(404);
      expect((await call('POST', `/opportunities/${o.id}/close`, W.exA.token, { outcome: 'WON' })).status).toBe(404);
      expect((await call('DELETE', `/opportunities/${o.id}`, W.exA.token)).status).toBe(404);
      const after = await prisma.opportunity.findUnique({ where: { id: o.id } });
      expect([after!.title, after!.stage, after!.deletedAt]).toEqual([o.title, 'PROSPECTING', null]);
      expect(after!.updatedAt).toEqual(before!.updatedAt);
      expect(await prisma.pipeline.count({ where: { opportunityId: o.id } })).toBe(1); // no stage move recorded
    }
  });

  it('pipeline /opportunities/:id/{history,current-stage,predict-close} on a foreign-lead opportunity → 404', async () => {
    for (const o of [W.oB, W.oX]) {
      for (const sub of ['history', 'current-stage', 'predict-close']) {
        expect([sub, (await call('GET', `/analytics/pipeline/opportunities/${o.id}/${sub}`, W.exA.token)).status]).toEqual([sub, 404]);
      }
    }
  });

  it('pipeline /stage/:stage (kanban list) shows only own-lead opportunities; total matches', async () => {
    const r = await call('GET', '/analytics/pipeline/stage/PROSPECTING', W.exA.token);
    expect(r.status).toBe(200);
    expect(r.body.opportunities.map((x: any) => x.opportunity.id)).toEqual([W.oA.id]);
    expect(r.body.total).toBe(1);
  });

  it('own-lead opportunity: detail 200 with the lead summary (shape unchanged)', async () => {
    const r = await call('GET', `/opportunities/${W.oA.id}`, W.exA.token);
    expect(r.status).toBe(200);
    expect(r.body.lead).toEqual({ id: W.LA.id, firstName: 'LA', lastName: 'Oilead', company: 'LA Co' });
    const list = await call('GET', '/opportunities?pageSize=200', W.exA.token);
    expect(list.body.data[0].lead).toEqual({ id: W.LA.id, firstName: 'LA', lastName: 'Oilead', company: 'LA Co' });
    for (const sub of ['history', 'current-stage', 'predict-close']) {
      expect([sub, (await call('GET', `/analytics/pipeline/opportunities/${W.oA.id}/${sub}`, W.exA.token)).status]).toEqual([sub, 200]);
    }
  });

  it('Organization Admin unchanged: sees all three, detail 200', async () => {
    const r = await call('GET', '/opportunities?pageSize=200', W.admin.token);
    expect(ids(r)).toEqual([W.oA.id, W.oB.id, W.oX.id].sort());
    expect(r.body.total).toBe(3);
    expect((await call('GET', `/opportunities/${W.oB.id}`, W.admin.token)).status).toBe(200);
    expect((await call('GET', `/analytics/pipeline/opportunities/${W.oB.id}/history`, W.admin.token)).status).toBe(200);
    const k = await call('GET', '/analytics/pipeline/stage/PROSPECTING', W.admin.token);
    expect(k.body.opportunities.map((x: any) => x.opportunity.id).sort()).toEqual([W.oA.id, W.oB.id, W.oX.id].sort());
  });
});

describe('I-2 invoices — non-admin (invoice:* at ORGANIZATION)', () => {
  it('list shows only invoices whose opportunity lead is own; ?opportunityId=<foreign> empty', async () => {
    const r = await call('GET', '/invoices', W.exA.token);
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([W.iA.id]);
    expect(r.body.total).toBe(1);
    expect(r.body.data[0].opportunity.lead.email).toBe(W.LA.email); // shape unchanged (full lead row)
    const foreign = await call('GET', `/invoices?opportunityId=${W.oB.id}`, W.exA.token);
    expect([ids(foreign), foreign.body.total]).toEqual([[], 0]);
  });

  it('GET / PATCH (fields, status→SENT) / DELETE a foreign-lead invoice → 404, row unchanged', async () => {
    const before = await prisma.invoice.findUnique({ where: { id: W.iB.id } });
    expect((await call('GET', `/invoices/${W.iB.id}`, W.exA.token)).status).toBe(404);
    expect((await call('PATCH', `/invoices/${W.iB.id}`, W.exA.token, { invoiceNotes: 'Hacked' })).status).toBe(404);
    expect((await call('PATCH', `/invoices/${W.iB.id}`, W.exA.token, { status: 'SENT' })).status).toBe(404);
    expect((await call('DELETE', `/invoices/${W.iB.id}`, W.exA.token)).status).toBe(404);
    const after = await prisma.invoice.findUnique({ where: { id: W.iB.id } });
    expect([after!.invoiceNotes, after!.status, after!.deletedAt]).toEqual([null, 'DRAFT', null]);
    expect(after!.updatedAt).toEqual(before!.updatedAt);
  });

  it('POST /payments against a foreign-lead invoice → 404, no payment, invoice unchanged', async () => {
    const before = await prisma.invoice.findUnique({ where: { id: W.iB.id } });
    const r = await call('POST', '/payments', W.exA.token, { invoiceId: W.iB.id, amount: 10 });
    expect(r.status).toBe(404);
    expect(await prisma.payment.count({ where: { invoiceId: W.iB.id } })).toBe(0);
    const after = await prisma.invoice.findUnique({ where: { id: W.iB.id } });
    expect([after!.status, after!.updatedAt]).toEqual([before!.status, before!.updatedAt]);
  });

  it('POST /invoices on a foreign-lead opportunity → 404, nothing written', async () => {
    for (const o of [W.oB, W.oX]) {
      const r = await call('POST', '/invoices', W.exA.token, { opportunityId: o.id, amount: 5, invoiceNumber: `inj-${o.id.slice(0, 6)}` });
      expect(r.status).toBe(404);
      expect(await prisma.invoice.count({ where: { opportunityId: o.id, invoiceNumber: `inj-${o.id.slice(0, 6)}` } })).toBe(0);
    }
  });

  it('own invoice: read, edit, create still work', async () => {
    expect((await call('GET', `/invoices/${W.iA.id}`, W.exA.token)).status).toBe(200);
    expect((await call('PATCH', `/invoices/${W.iA.id}`, W.exA.token, { invoiceNotes: 'mine' })).status).toBe(200);
    expect((await call('POST', '/invoices', W.exA.token, { opportunityId: W.oA.id, amount: 5 })).status).toBe(201);
    expect((await call('POST', '/payments', W.exA.token, { invoiceId: W.iA.id, amount: 10 })).status).toBe(201);
  });

  it('Organization Admin unchanged: sees both, detail/edit 200', async () => {
    const r = await call('GET', '/invoices', W.admin.token);
    expect(ids(r)).toEqual(expect.arrayContaining([W.iA.id, W.iB.id]));
    expect((await call('GET', `/invoices/${W.iB.id}`, W.admin.token)).status).toBe(200);
    expect((await call('PATCH', `/invoices/${W.iB.id}`, W.admin.token, { internalNotes: 'admin' })).status).toBe(200);
    expect((await call('POST', '/payments', W.admin.token, { invoiceId: W.iB.id, amount: 10 })).status).toBe(201);
  });
});

describe('I-3 payments — non-admin (payment:* at ORGANIZATION); a payment resolves its lead via invoice → opportunity → lead', () => {
  let pA: { id: string }; let pB: { id: string };
  beforeAll(async () => {
    pA = await prisma.payment.create({ data: { tenantId: W.tenantId, invoiceId: W.iA.id, amount: 1, notes: 'pA' } });
    pB = await prisma.payment.create({ data: { tenantId: W.tenantId, invoiceId: W.iB.id, amount: 1, notes: 'pB' } });
  });

  it('list shows only payments whose invoice lead is own; total matches; ?invoiceId=<foreign> empty', async () => {
    const r = await call('GET', '/payments', W.exA.token);
    expect(r.status).toBe(200);
    expect(ids(r)).toContain(pA.id);
    expect(ids(r)).not.toContain(pB.id);
    expect((r.body.data as any[]).every(x => x.invoiceId === W.iA.id)).toBe(true);
    expect(r.body.total).toBe(r.body.data.length);
    const foreign = await call('GET', `/payments?invoiceId=${W.iB.id}`, W.exA.token);
    expect([ids(foreign), foreign.body.total]).toEqual([[], 0]);
  });

  it('GET / PATCH / DELETE a foreign-lead payment → 404, row unchanged', async () => {
    const before = await prisma.payment.findUnique({ where: { id: pB.id } });
    expect((await call('GET', `/payments/${pB.id}`, W.exA.token)).status).toBe(404);
    expect((await call('PATCH', `/payments/${pB.id}`, W.exA.token, { notes: 'Hacked', status: 'CANCELLED' })).status).toBe(404);
    expect((await call('DELETE', `/payments/${pB.id}`, W.exA.token)).status).toBe(404);
    const after = await prisma.payment.findUnique({ where: { id: pB.id } });
    expect([after!.notes, after!.status, after!.deletedAt]).toEqual(['pB', before!.status, null]);
    expect(after!.updatedAt).toEqual(before!.updatedAt);
  });

  it('own payment: read, edit, delete still work', async () => {
    expect((await call('GET', `/payments/${pA.id}`, W.exA.token)).status).toBe(200);
    const e = await call('PATCH', `/payments/${pA.id}`, W.exA.token, { notes: 'mine' });
    expect([e.status, e.body.notes]).toEqual([200, 'mine']);
    const extra = await prisma.payment.create({ data: { tenantId: W.tenantId, invoiceId: W.iA.id, amount: 1 } });
    expect((await call('DELETE', `/payments/${extra.id}`, W.exA.token)).status).toBe(204);
    expect((await prisma.payment.findUnique({ where: { id: extra.id } }))!.deletedAt).not.toBeNull();
  });

  it('Organization Admin unchanged: sees both, detail/edit 200', async () => {
    const r = await call('GET', '/payments', W.admin.token);
    expect(ids(r)).toEqual(expect.arrayContaining([pA.id, pB.id]));
    expect(r.body.total).toBe(r.body.data.length);
    expect((await call('GET', `/payments/${pB.id}`, W.admin.token)).status).toBe(200);
    expect((await call('PATCH', `/payments/${pB.id}`, W.admin.token, { notes: 'admin' })).status).toBe(200);
  });
});

describe('I-4 activities — non-admin (activity:* at ORGANIZATION); every activity hangs off an opportunity (opportunityId is required)', () => {
  let aA: { id: string }; let aB: { id: string }; let aX: { id: string };
  const mkAct = (opportunityId: string, userId: string, subject: string) =>
    prisma.activity.create({ data: { tenantId: W.tenantId, opportunityId, userId, type: 'CALL', subject } });
  beforeAll(async () => {
    aA = await mkAct(W.oA.id, W.exA.id, 'aA');
    aB = await mkAct(W.oB.id, W.exB.id, 'aB');
    aX = await mkAct(W.oB.id, W.exA.id, 'aX'); // logged by exA, but on exB's lead: the lead decides
  });

  it('every list mode excludes activities on another user\'s lead; totals match', async () => {
    for (const q of [`?opportunityId=${W.oB.id}`, `?opportunityId=${W.oX.id}`, `?actorUserId=${W.exB.id}`]) {
      const r = await call('GET', `/activities${q}`, W.exA.token);
      expect([q, r.status, ids(r), r.body.total]).toEqual([q, 200, [], 0]);
    }
    for (const q of ['', '?type=CALL', `?actorUserId=${W.exA.id}`]) {
      const r = await call('GET', `/activities${q}`, W.exA.token);
      expect([q, r.status, ids(r), r.body.total]).toEqual([q, 200, [aA.id], 1]);
    }
  });

  it('POST with a foreign-lead (or cross-tenant / unknown) opportunityId → 404, nothing written', async () => {
    for (const opportunityId of [W.oB.id, W.oX.id, uid()]) {
      const r = await call('POST', '/activities', W.exA.token, { opportunityId, type: 'CALL', subject: `inj-${opportunityId.slice(0, 6)}` });
      expect(r.status).toBe(404);
      expect(await prisma.activity.count({ where: { subject: `inj-${opportunityId.slice(0, 6)}` } })).toBe(0);
    }
  });

  it('GET / PUT / complete / DELETE an activity on a foreign-lead opportunity → 404, row unchanged', async () => {
    for (const a of [aB, aX]) {
      const before = await prisma.activity.findUnique({ where: { id: a.id } });
      expect((await call('GET', `/activities/${a.id}`, W.exA.token)).status).toBe(404);
      expect((await call('PUT', `/activities/${a.id}`, W.exA.token, { subject: 'Hacked' })).status).toBe(404);
      expect((await call('POST', `/activities/${a.id}/complete`, W.exA.token)).status).toBe(404);
      expect((await call('DELETE', `/activities/${a.id}`, W.exA.token)).status).toBe(404);
      const after = await prisma.activity.findUnique({ where: { id: a.id } });
      expect([after!.subject, after!.completedAt, after!.deletedAt]).toEqual([before!.subject, null, null]);
      expect(after!.updatedAt).toEqual(before!.updatedAt);
    }
  });

  it('own-lead activity: create, list by opportunity, read, edit, complete, delete still work', async () => {
    const c = await call('POST', '/activities', W.exA.token, { opportunityId: W.oA.id, type: 'EMAIL', subject: 'own' });
    expect(c.status).toBe(201);
    expect(ids(await call('GET', `/activities?opportunityId=${W.oA.id}`, W.exA.token))).toEqual([aA.id, c.body.id].sort());
    expect((await call('GET', `/activities/${aA.id}`, W.exA.token)).status).toBe(200);
    expect((await call('PUT', `/activities/${c.body.id}`, W.exA.token, { subject: 'own2' })).body.subject).toBe('own2');
    expect((await call('POST', `/activities/${c.body.id}/complete`, W.exA.token)).body.completedAt).not.toBeNull();
    expect((await call('DELETE', `/activities/${c.body.id}`, W.exA.token)).status).toBe(204);
  });

  it('Organization Admin unchanged: lists, reads and logs against any lead\'s opportunity', async () => {
    const r = await call('GET', `/activities?opportunityId=${W.oB.id}`, W.admin.token);
    expect([ids(r), r.body.total]).toEqual([[aB.id, aX.id].sort(), 2]);
    expect((await call('GET', `/activities/${aB.id}`, W.admin.token)).status).toBe(200);
    expect((await call('PUT', `/activities/${aB.id}`, W.admin.token, { notes: 'admin' })).status).toBe(200);
    expect((await call('POST', '/activities', W.admin.token, { opportunityId: W.oB.id, type: 'CALL', subject: 'adm' })).status).toBe(201);
  });
});

describe('I-5 analytics — sums/counts over opportunities follow the lead filter (opportunity:view: Sales Manager + Sales Executive presets)', () => {
  let h: Record<string, string>;
  beforeAll(async () => {
    // A won deal on exB's lead: 10 days created→closed, one completed PROSPECTING stage of 10 days.
    const day = 86_400_000; const now = Date.now();
    const won = await prisma.opportunity.create({ data: {
      tenantId: W.tenantId, leadId: W.LB.id, ownerId: W.exB.id, title: 'oBw', value: 500, stage: 'CLOSED_WON',
      createdAt: new Date(now - 10 * day), closedAt: new Date(now),
    } });
    await prisma.pipeline.create({ data: { tenantId: W.tenantId, opportunityId: won.id, stage: 'PROSPECTING', enteredAt: new Date(now - 10 * day), exitedAt: new Date(now) } });
    await prisma.pipeline.create({ data: { tenantId: W.tenantId, opportunityId: won.id, stage: 'CLOSED_WON', enteredAt: new Date(now) } });
    const sales = await prisma.department.create({ data: { tenantId: W.tenantId, name: 'Sales' } });
    await prisma.user.updateMany({ where: { id: { in: [W.exA.id, W.admin.id] } }, data: { departmentId: sales.id } });
    h = { 'x-department-id': sales.id };
  });

  it('GET /dashboard/metrics (Sales): non-admin totals cover only own-lead opportunities', async () => {
    const r = await call('GET', '/dashboard/metrics', W.exA.token, undefined, h);
    expect(r.status).toBe(200);
    const { pipelineValue, activeDeals, winRate, avgVelocity, pipelineByStage } = r.body.data;
    expect({ pipelineValue, activeDeals, winRate, avgVelocity, pipelineByStage })
      .toEqual({ pipelineValue: 1000, activeDeals: 1, winRate: 0, avgVelocity: 0, pipelineByStage: [{ stage: 'PROSPECTING', count: 1, value: 1000 }] });
  });

  it('GET /analytics/pipeline/analytics and /velocity: non-admin totals cover only own-lead opportunities', async () => {
    const a = await call('GET', '/analytics/pipeline/analytics', W.exA.token);
    expect(a.status).toBe(200);
    expect([a.body.totalActiveOpportunities, a.body.totalPipelineValue, a.body.byStage.PROSPECTING, a.body.byStage.CLOSED_WON, a.body.closureStats, a.body.stageVelocity])
      .toEqual([1, '1000.00', 1, 0, { won: 0, lost: 0, winRate: 0 }, []]);
    const v = await call('GET', '/analytics/pipeline/velocity', W.exA.token);
    expect([v.status, v.body.velocity]).toEqual([200, []]);
  });

  it('Organization Admin totals unchanged (tenant-wide)', async () => {
    const d = (await call('GET', '/dashboard/metrics', W.admin.token, undefined, h)).body.data;
    expect([d.pipelineValue, d.activeDeals, d.winRate, d.avgVelocity, d.pipelineByStage])
      .toEqual([3000, 3, 25, 10, [{ stage: 'PROSPECTING', count: 3, value: 3000 }]]);
    const a = (await call('GET', '/analytics/pipeline/analytics', W.admin.token)).body;
    expect([a.totalActiveOpportunities, a.totalPipelineValue, a.byStage.PROSPECTING, a.byStage.CLOSED_WON, a.closureStats, a.stageVelocity])
      .toEqual([3, '3000.00', 3, 1, { won: 1, lost: 0, winRate: 100 }, [{ stage: 'PROSPECTING', avgDays: 10, count: 1 }]]);
    expect((await call('GET', '/analytics/pipeline/velocity', W.admin.token)).body.velocity).toEqual([{ stage: 'PROSPECTING', avgDays: 10, count: 1 }]);
  });
});

describe('I-6 opportunity contactId — a non-admin may only reference a contact it can address (contactScope)', () => {
  let cA: { id: string }; let cB: { id: string }; let cFree: { id: string };
  const mkC = (tag: string, leadId: string | null) =>
    prisma.contact.create({ data: { tenantId: W.tenantId, leadId, firstName: tag, lastName: 'Ctopp' } });
  beforeAll(async () => {
    cA = await mkC('cA', W.LA.id); cB = await mkC('cB', W.LB.id); cFree = await mkC('cFree', null);
  });

  it('POST /opportunities with a lead-less or foreign-lead contactId → 404, nothing written', async () => {
    for (const c of [cFree, cB]) {
      const r = await call('POST', '/opportunities', W.exA.token, { leadId: W.LA.id, contactId: c.id, title: `inj-${c.id.slice(0, 6)}`, value: 1 });
      expect(r.status).toBe(404);
      expect(await prisma.opportunity.count({ where: { title: `inj-${c.id.slice(0, 6)}` } })).toBe(0);
    }
  });

  it('PUT /opportunities/:own { contactId: lead-less / foreign } → 404, link unchanged', async () => {
    const before = await prisma.opportunity.findUnique({ where: { id: W.oA.id } });
    for (const c of [cFree, cB]) {
      expect((await call('PUT', `/opportunities/${W.oA.id}`, W.exA.token, { contactId: c.id, title: 'Linked' })).status).toBe(404);
    }
    const after = await prisma.opportunity.findUnique({ where: { id: W.oA.id } });
    expect([after!.contactId, after!.title, after!.updatedAt]).toEqual([before!.contactId, before!.title, before!.updatedAt]);
  });

  it('own-lead contact still links (create + update)', async () => {
    const r = await call('POST', '/opportunities', W.exA.token, { leadId: W.LA.id, contactId: cA.id, title: 'withContact', value: 1 });
    expect(r.status).toBe(201);
    expect((await call('PUT', `/opportunities/${r.body.id}`, W.exA.token, { contactId: cA.id })).status).toBe(200);
  });

  it('Organization Admin unchanged: may link a lead-less contact', async () => {
    const r = await call('POST', '/opportunities', W.admin.token, { leadId: W.LB.id, contactId: cFree.id, title: 'admFree', value: 1 });
    expect(r.status).toBe(201);
  });
});
