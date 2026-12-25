/**
 * Gate cells (HTTP integration, real app, no mocks): a Documentation Manager (doc:case:view-all, owns no
 * lead) must still open a HANDED-OFF case whose lead is owned by a Sales user, and the case-context panel
 * reads (?caseId=) must answer 200, while the lead endpoints stay assigned-only without ?caseId=.
 * The case is created by the real Sales-side handoff (POST /leads/:id/handoff/confirm).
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
let tenantId: string;
const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.12`; };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

type U = { id: string; token: string };
let salesExec: U, docMgr: U, docExec: U;
let leadId: string, caseId: string;       // handed off, owned by salesExec
let freeLeadId: string;                    // Sales-owned, no case

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: `doc-mgr-gate-${tenantId.slice(0, 8)}` } });
  const sales = (await prisma.department.create({ data: { tenantId, name: 'Sales' } })).id;
  const docs = (await prisma.department.create({ data: { tenantId, name: 'Documentation' } })).id;
  const mkRole = async (name: string, slugs: string[]) => {
    const r = await prisma.role.create({ data: { tenantId, name } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
    if (perms.length !== slugs.length) throw new Error(`missing perms for ${name}`);
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    return r.id;
  };
  const docBase = ['lead:view', 'lead:assign', 'doc:view', 'doc:create', 'lead:receive:documentation', 'handoff:accept'];
  const rSales = await mkRole('Sales Executive', ['lead:view', 'lead:create', 'lead:edit', 'handoff:submit']);
  const rMgr = await mkRole('Documentation Manager', [...docBase, 'doc:case:view-all']);
  const rExec = await mkRole('Documentation Executive', docBase);
  const mkUser = async (label: string, departmentId: string, roleId: string): Promise<U> => {
    const u = await prisma.user.create({ data: {
      id: uid(), tenantId, email: `${label}-${uid().slice(0, 6)}@test.invalid`, password: pw, status: UserStatus.ACTIVE, firstName: label, departmentId,
    } });
    await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType: ScopeType.OWN } });
    const sessionId = uid();
    await prisma.session.create({ data: {
      id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
  };
  salesExec = await mkUser('salesExec', sales, rSales);
  docMgr = await mkUser('docMgr', docs, rMgr);
  docExec = await mkUser('docExec', docs, rExec);

  const mkLead = (tag: string, extra: Record<string, unknown> = {}) => prisma.lead.create({ data: {
    tenantId, firstName: tag, lastName: 'Gate', company: `${tag} Co`, email: `${tag}-${uid().slice(0, 6)}@gate.invalid`,
    phone: `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, ownerId: salesExec.id, ...extra,
  } });
  leadId = (await mkLead('handed', { stage: 'QUALIFIED' })).id;
  freeLeadId = (await mkLead('free')).id;

  const h = await call('POST', `/leads/${leadId}/handoff/confirm`, salesExec.token, {});
  expect(h.status).toBe(201);
  caseId = h.body.data.id;
}, 120_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  const w = { where: { tenantId } };
  await prisma.session.deleteMany(w).catch(() => {});
  await prisma.docCaseEvent.deleteMany(w).catch(() => {});
  await prisma.docCase.deleteMany(w).catch(() => {});
  await prisma.auditLog?.deleteMany?.(w).catch(() => {});
  await prisma.contact.deleteMany(w).catch(() => {});
  await prisma.lead.deleteMany(w).catch(() => {});
  await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
  await prisma.role.deleteMany(w).catch(() => {});
  await prisma.notification.deleteMany(w).catch(() => {});
  await prisma.user.deleteMany(w).catch(() => {});
  await prisma.department.deleteMany(w).catch(() => {});
  await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 120_000);

const panel = (id = leadId, cid = caseId) => [`/leads/${id}?caseId=${cid}`, `/leads/${id}/contacts?caseId=${cid}`, `/leads/${id}/wa-channels?caseId=${cid}`];

describe('Documentation Manager on a handed-off case (lead owned by Sales)', () => {
  it('fixture: the real handoff produced an open, handed-off case on a Sales-owned lead', async () => {
    const c = await prisma.docCase.findUnique({ where: { id: caseId } });
    expect([c!.handoffState, c!.leadId]).toEqual(['HANDED_OFF', leadId]);
    expect((await prisma.lead.findUnique({ where: { id: leadId } }))!.ownerId).toBe(salesExec.id);
  });

  it('the inbox sends exactly what it shows, oldest first', async () => {
    const later = await prisma.lead.create({ data: { tenantId, firstName: 'later', lastName: 'Gate', ownerId: salesExec.id } });
    await prisma.docCase.create({ data: { tenantId, leadId: later.id, createdBy: salesExec.id, status: 'INCOMING', handoffState: 'HANDED_OFF', handoffAt: new Date(Date.now() + 60_000) } });
    const { status, body } = await call('GET', '/cases/incoming', docMgr.token);
    expect([status, body.data.map((c: any) => c.lead.firstName)]).toEqual([200, ['handed', 'later']]);
    const [c, lead] = [await prisma.docCase.findUniqueOrThrow({ where: { id: caseId } }), await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })];
    expect(body.data[0]).toEqual({
      id: caseId, caseNumber: c.caseNumber, status: 'INCOMING', handoffAt: c.handoffAt!.toISOString(),
      lead: { id: leadId, firstName: 'handed', lastName: 'Gate', company: 'handed Co', phone: lead.phone },
    });
    await prisma.docCase.deleteMany({ where: { leadId: later.id } });
  });

  it('manager opens the case and sees it in the queue (200)', async () => {
    expect((await call('GET', `/documentation/cases/${caseId}`, docMgr.token)).status).toBe(200);
    const q = await call('GET', '/documentation/cases?pageSize=100', docMgr.token);
    expect(q.status).toBe(200);
    expect((q.body.data as any[]).map(x => x.id)).toContain(caseId);
  });

  it('manager reads the case-context panel with ?caseId= (200 x3)', async () => {
    for (const p of panel()) expect([p, (await call('GET', p, docMgr.token)).status]).toEqual([p, 200]);
  });

  it('the same reads without ?caseId= stay assigned-only (404)', async () => {
    for (const p of [`/leads/${leadId}`, `/leads/${leadId}/contacts`, `/leads/${leadId}/wa-channels`])
      expect([p, (await call('GET', p, docMgr.token)).status]).toEqual([p, 404]);
  });

  it('?caseId= of a different lead does not widen the read (404)', async () => {
    const other = await prisma.lead.create({ data: { tenantId, firstName: 'other', lastName: 'Gate', ownerId: salesExec.id } });
    expect((await call('GET', `/leads/${other.id}?caseId=${caseId}`, docMgr.token)).status).toBe(404);
  });
});

describe('Documentation Executive without view-all and without ownership', () => {
  it('gets 404 on the case and on the panel reads', async () => {
    expect((await call('GET', `/documentation/cases/${caseId}`, docExec.token)).status).toBe(404);
    for (const p of panel()) expect([p, (await call('GET', p, docExec.token)).status]).toEqual([p, 404]);
  });

  it('does not see the case in its queue', async () => {
    const q = await call('GET', '/documentation/cases?pageSize=100', docExec.token);
    expect(q.status).toBe(200);
    expect((q.body.data as any[]).map(x => x.id)).not.toContain(caseId);
  });
});

describe('POST /documentation/cases (manual New Case) honours the view-all policy', () => {
  it('Doc Manager (view-all) can open a case on a Sales-owned lead it does not own: 201', async () => {
    const r = await call('POST', '/documentation/cases', docMgr.token, { leadId: freeLeadId });
    expect(r.status).toBe(201);
    expect(await prisma.docCase.count({ where: { leadId: freeLeadId } })).toBe(1);
  });

  it('Doc Executive (no view-all) on a lead it cannot see: 404, nothing created', async () => {
    const lead = await prisma.lead.create({ data: { tenantId, firstName: 'execprobe', lastName: 'Gate', ownerId: salesExec.id } });
    expect((await call('POST', '/documentation/cases', docExec.token, { leadId: lead.id })).status).toBe(404);
    expect(await prisma.docCase.count({ where: { leadId: lead.id } })).toBe(0);
  });

  it('Doc Manager with a lead id from another tenant: not 201, nothing created', async () => {
    const t2 = uid();
    await prisma.tenant.create({ data: { id: t2, name: `doc-mgr-gate-x-${t2.slice(0, 8)}` } });
    const foreign = await prisma.lead.create({ data: { tenantId: t2, firstName: 'foreign', lastName: 'Gate' } });
    try {
      const r = await call('POST', '/documentation/cases', docMgr.token, { leadId: foreign.id });
      expect(r.status).not.toBe(201);
      expect(await prisma.docCase.count({ where: { leadId: foreign.id } })).toBe(0);
    } finally {
      // A regression could have created a case on the foreign lead: remove it before the lead.
      await prisma.docCase.deleteMany({ where: { leadId: foreign.id } });
      await prisma.lead.deleteMany({ where: { tenantId: t2 } });
      await prisma.tenant.deleteMany({ where: { id: t2 } });
    }
  });
});
