/**
 * Assigned-only lead visibility (HTTP integration: the real app, every router + auth/permission
 * middleware, PostgreSQL, no mocks).
 *
 * Binding policy (2026-12-16): on every lead-serving surface, a caller who is not Organization Admin
 * (the tenant's system role) sees only leads assigned to their own account (Lead.ownerId), plus leads
 * they assigned (Lead.managerId) only while a current role grants lead:view:assigned-by-me. A role's
 * scopeType (TEAM / DEPARTMENT / ORGANIZATION) no longer widens lead visibility. Organization Admin
 * keeps the scope model. Roles are additive: adding a role never replaces or removes another, and a
 * role change takes effect on the next request of an already-open session.
 *
 * Preserved by design (not asserted as leaks here): the Documentation Manager's doc:case:view-all case
 * queue, GET /cases/incoming for handoff:accept holders, and ?caseId= case-context lead reads.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType, LeadActivityType } from '@prisma/client';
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
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.11`; };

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
const ids = (r: { body: any }) => ((r.body?.data ?? []) as any[]).map(x => x.id as string).sort();
const leadIdsOf = (r: { body: any }) => [...new Set(((r.body?.data ?? []) as any[]).map(x => x.leadId as string))].sort();

type U = { id: string; token: string };
type World = Awaited<ReturnType<typeof mkWorld>>;

async function mkWorld() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `assigned-only-${tenantId.slice(0, 8)}` } });
  const sales = (await prisma.department.create({ data: { tenantId, name: 'Sales' } })).id;
  const docs = (await prisma.department.create({ data: { tenantId, name: 'Documentation' } })).id;

  const mkRole = async (name: string, slugs: string[], isSystem = false) => {
    const r = await prisma.role.create({ data: { tenantId, name, isSystem } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
    if (perms.length !== slugs.length) throw new Error(`missing perms for ${name}: ${slugs.filter(s => !perms.some(p => p.slug === s))}`);
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    return r.id;
  };
  // Mirrors the presets (src/domain/preset-roles.ts); Organization Admin is the system role.
  const R = {
    orgAdmin: await mkRole('Organization Admin', ['role:manage', 'lead:view', 'lead:create', 'lead:edit', 'lead:delete', 'lead:assign', 'doc:view', 'doc:create', 'doc:case:view-all', 'handoff:accept', 'lead:view:assigned-by-me', 'user:view', 'lead:receive:documentation', 'handoff:submit', 'opportunity:create'], true),
    salesMgr: await mkRole('Sales Manager', ['lead:view', 'lead:create', 'lead:edit', 'lead:delete', 'lead:assign', 'lead:view:assigned-by-me', 'user:view']),
    salesExec: await mkRole('Sales Executive', ['lead:view', 'lead:create', 'lead:edit', 'lead:delete']),
    docMgr: await mkRole('Documentation Manager', ['lead:view', 'lead:assign', 'doc:view', 'doc:create', 'lead:receive:documentation', 'doc:case:view-all', 'handoff:accept']),
    docExec: await mkRole('Documentation Executive', ['lead:view', 'lead:assign', 'doc:view', 'doc:create', 'lead:receive:documentation', 'handoff:accept']),
  };

  const mkUser = async (label: string, departmentId: string): Promise<U> => {
    const u = await prisma.user.create({ data: {
      id: uid(), tenantId, email: `${label}-${uid().slice(0, 6)}@test.invalid`, password: pw, status: UserStatus.ACTIVE, firstName: label, departmentId,
    } });
    const sessionId = uid();
    await prisma.session.create({ data: {
      id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
  };

  const admin = await mkUser('admin', sales);
  await prisma.userRole.create({ data: { userId: admin.id, roleId: R.orgAdmin, scopeType: ScopeType.ORGANIZATION } });
  const addRole = (roleId: string, userId: string, scopeType: ScopeType = ScopeType.OWN) =>
    call('POST', `/roles/${roleId}/users`, admin.token, { userId, scopeType });
  const removeRole = (roleId: string, userId: string) => call('DELETE', `/roles/${roleId}/users/${userId}`, admin.token);

  const salesMgr = await mkUser('salesMgr', sales);  // a manager assigned at DEPARTMENT scope
  const exA = await mkUser('exA', sales);            // ordinary executive, OWN
  const exB = await mkUser('exB', sales);            // ordinary executive assigned at DEPARTMENT scope
  const docE = await mkUser('docE', docs);           // Documentation Executive, OWN
  const dual = await mkUser('dual', sales);          // Sales Executive + Documentation Executive
  for (const [r, u, s] of [
    [R.salesMgr, salesMgr, ScopeType.DEPARTMENT], [R.salesExec, exA, ScopeType.OWN], [R.salesExec, exB, ScopeType.DEPARTMENT],
    [R.docExec, docE, ScopeType.OWN], [R.salesExec, dual, ScopeType.OWN], [R.docExec, dual, ScopeType.OWN],
  ] as Array<[string, U, ScopeType]>) expect((await addRole(r, u.id, s)).status).toBe(201);

  const mkLead = async (tag: string, ownerId: string | null, o: { deleted?: boolean; managerId?: string } = {}) => {
    const l = await prisma.lead.create({ data: {
      tenantId, firstName: tag, lastName: 'Vislead', company: `${tag} Co`, email: `${tag}-${uid().slice(0, 6)}@vis.invalid`,
      phone: `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, ownerId, managerId: o.managerId ?? null,
      deletedAt: o.deleted ? new Date() : null,
    } });
    await prisma.leadNote.create({ data: { tenantId, leadId: l.id, authorId: admin.id, content: `${tag} note` } });
    await prisma.leadActivity.create({ data: { tenantId, leadId: l.id, type: LeadActivityType.MEETING_SCHEDULED, state: 'PENDING', subject: `${tag} meeting`, scheduledAt: new Date(Date.now() - 86_400_000) } });
    return l;
  };
  const L = {
    A1: await mkLead('A1', exA.id), A2: await mkLead('A2', exA.id),
    B1: await mkLead('B1', exB.id), B2: await mkLead('B2', exB.id),
    D1: await mkLead('D1', docE.id),
    dualS: await mkLead('dualS', dual.id), dualD: await mkLead('dualD', dual.id),
    U: await mkLead('U', null),
    Adel: await mkLead('Adel', exA.id, { deleted: true }), Bdel: await mkLead('Bdel', exB.id, { deleted: true }),
    A3: await mkLead('A3', salesMgr.id),
  };
  // The Sales Manager assigns its own lead A3 to exA through the real API (Lead.managerId = salesMgr).
  // A non-admin can only assign leads it can see, so the lead starts as the manager's own.
  expect((await call('POST', '/leads/bulk-assign', salesMgr.token, { mode: 'MANUAL', leadIds: [L.A3.id], userId: exA.id })).status).toBe(200);
  const mkCase = async (leadId: string) => (await prisma.docCase.create({ data: { tenantId, leadId, createdBy: admin.id, status: 'ACTIVE' } })).id;
  const C = { D1: await mkCase(L.D1.id), dualD: await mkCase(L.dualD.id), B2: await mkCase(L.B2.id) };

  return { tenantId, R, admin, salesMgr, exA, exB, docE, dual, L, C, addRole, removeRole, mkUser, mkRole, sales, docs };
}

let W: World;
let other: World;   // a second tenant, for cross-tenant cells

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  W = await mkWorld();
  other = await mkWorld();
}, 120_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const tenantId of tenants) {
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.message.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.conversation.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCaseEvent.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadNote.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadActivity.deleteMany({ where: { tenantId } }).catch(() => {});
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

/** Every list-shaped lead surface for `t` returns exactly `expected` (ids), totals included. */
async function expectLeadSurfaces(t: string, expected: string[]) {
  const exp = [...expected].sort();
  const list = await call('GET', '/leads?pageSize=200', t);
  expect(list.status).toBe(200);
  expect(ids(list)).toEqual(exp);
  expect(list.body.total).toBe(exp.length);
  const searched = await call('GET', '/leads?pageSize=200&search=Vislead', t);
  expect(ids(searched)).toEqual(exp);
  expect(searched.body.total).toBe(exp.length);
  const exported = await call('GET', '/leads/export?search=Vislead', t);
  expect(ids(exported)).toEqual(exp);
  const counts = await call('GET', '/leads/stage-counts', t);
  expect(Object.values(counts.body.data as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(exp.length);
  const acts = await call('GET', '/lead-activities?filter=ALL&pageSize=200', t);
  expect(leadIdsOf(acts)).toEqual(exp);
  const overdue = await call('GET', '/lead-activities?filter=OVERDUE&pageSize=200', t);
  expect(leadIdsOf(overdue)).toEqual(exp);
}

/** Every id-addressed lead surface denies `leadId` to `t` (404, the existing convention). */
async function expectLeadDenied(t: string, leadId: string) {
  for (const p of [`/leads/${leadId}`, `/leads/${leadId}/contacts`, `/leads/${leadId}/notes`, `/leads/${leadId}/notes/summary`,
    `/leads/${leadId}/phones`, `/leads/${leadId}/wa-channels`, `/leads/${leadId}/activities`, `/whatsapp/conversations/${leadId}`]) {
    expect([p, (await call('GET', p, t)).status]).toEqual([p, 404]);
  }
  expect((await call('PUT', `/leads/${leadId}`, t, { priority: 'HIGH' })).status).toBe(404);
  expect((await call('POST', `/leads/${leadId}/notes`, t, { content: 'probe' })).status).toBe(404);
  expect((await call('POST', '/whatsapp/send', t, { leadId, message: { body: 'probe' } })).status).toBe(404);
}

// ── B. Isolation ────────────────────────────────────────────────────────────

describe('B. isolation — each caller sees only leads assigned to their own account', () => {
  it('OWN executive: own leads only, on every list surface', async () => {
    await expectLeadSurfaces(W.exA.token, [W.L.A1.id, W.L.A2.id, W.L.A3.id]);
  });

  it('executive assigned at DEPARTMENT scope: still own leads only (scope no longer widens leads)', async () => {
    await expectLeadSurfaces(W.exB.token, [W.L.B1.id, W.L.B2.id]);
    await expectLeadDenied(W.exB.token, W.L.A1.id);
  });

  it('Sales Manager at DEPARTMENT scope: own + assigned-by-me only, not the whole department', async () => {
    await expectLeadSurfaces(W.salesMgr.token, [W.L.A3.id]);
    await expectLeadDenied(W.salesMgr.token, W.L.B1.id);
    expect((await call('GET', `/leads/${W.L.A3.id}`, W.salesMgr.token)).status).toBe(200);
  });

  it('Organization Admin keeps the whole tenant, unassigned leads included', async () => {
    const all = await call('GET', '/leads?pageSize=200', W.admin.token);
    expect(ids(all)).toEqual(expect.arrayContaining([W.L.A1.id, W.L.B1.id, W.L.D1.id, W.L.U.id, W.L.A3.id]));
  });

  it('Recycle Bin lists only your own deleted leads', async () => {
    expect(ids(await call('GET', '/leads/deleted?pageSize=200', W.exA.token))).toEqual([W.L.Adel.id]);
    expect(ids(await call('GET', '/leads/deleted?pageSize=200', W.exB.token))).toEqual([W.L.Bdel.id]);
    expect(ids(await call('GET', '/leads/deleted?pageSize=200', W.admin.token))).toEqual([W.L.Adel.id, W.L.Bdel.id].sort());
  });

  it('duplicate check never returns another user\'s lead', async () => {
    const r = await call('GET', `/leads/check-duplicates?email=${encodeURIComponent(W.L.B1.email!)}`, W.exA.token);
    expect(r.status).toBe(200);
    expect((r.body.data as any[]).map(l => l.id)).not.toContain(W.L.B1.id);
    const own = await call('GET', `/leads/check-duplicates?email=${encodeURIComponent(W.L.A1.email!)}`, W.exA.token);
    expect((own.body.data as any[]).map(l => l.id)).toContain(W.L.A1.id);
  });

  it('WhatsApp conversations and send are scoped like every other lead read', async () => {
    expect((await call('GET', `/whatsapp/conversations/${W.L.A1.id}`, W.exA.token)).status).toBe(200);
    expect((await call('GET', `/whatsapp/conversations/${W.L.B1.id}`, W.exA.token)).status).toBe(404);
    expect((await call('POST', '/whatsapp/send', W.exA.token, { leadId: W.L.B1.id, message: { body: 'probe' } })).status).toBe(404);
  });

  it('a case can only be opened on a lead you can see', async () => {
    const foreign = await call('POST', '/documentation/cases', W.docE.token, { leadId: W.L.B1.id });
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toContain('B1 Co');
  });
});

// ── C. Multi-department ─────────────────────────────────────────────────────

describe('C. multi-department — Sales + Documentation roles coexist, data never merges', () => {
  it('sees its own Sales lead and its own Documentation lead, nobody else\'s', async () => {
    await expectLeadSurfaces(W.dual.token, [W.L.dualS.id, W.L.dualD.id]);
    const q = await call('GET', '/documentation/cases?pageSize=100', W.dual.token);
    expect(ids(q)).toEqual([W.C.dualD]);
    expect((await call('GET', `/documentation/cases/${W.C.D1}`, W.dual.token)).status).toBe(404);
    await expectLeadDenied(W.dual.token, W.L.D1.id);
    await expectLeadDenied(W.dual.token, W.L.A1.id);
  });

  it('Documentation Executive: own lead and own case only', async () => {
    await expectLeadSurfaces(W.docE.token, [W.L.D1.id]);
    expect(ids(await call('GET', '/documentation/cases?pageSize=100', W.docE.token))).toEqual([W.C.D1]);
  });
});

// ── D. Adversarial API ──────────────────────────────────────────────────────

describe('D. adversarial — ids, filters, pagination and tenant boundaries', () => {
  it('another user\'s lead id is denied on every id-addressed surface', async () => {
    for (const leadId of [W.L.B1.id, W.L.D1.id, W.L.U.id]) await expectLeadDenied(W.exA.token, leadId);
  });

  it('assignee/role filters and search terms cannot widen visibility', async () => {
    expect(ids(await call('GET', `/leads?pageSize=200&ownerId=${W.exB.id}`, W.exA.token))).toEqual([]);
    expect(ids(await call('GET', '/leads?pageSize=200&ownerId=UNASSIGNED', W.exA.token))).toEqual([]);
    expect(ids(await call('GET', `/leads?pageSize=200&roleId=${W.R.salesExec}`, W.exA.token))).toEqual([W.L.A1.id, W.L.A2.id, W.L.A3.id].sort());
    // Search the company "B1 Co" (a space cannot occur in the random-hex fixture emails) and prove the
    // term does hit B1 for a caller who may see it, so the empty result is a real denial.
    expect(ids(await call('GET', '/leads?pageSize=200&search=B1%20Co', W.exB.token))).toContain(W.L.B1.id);
    expect(ids(await call('GET', '/leads?pageSize=200&search=B1%20Co', W.exA.token))).toEqual([]);
    expect(leadIdsOf(await call('GET', `/lead-activities?filter=ALL&pageSize=200&ownerId=${W.exB.id}`, W.exA.token))).toEqual([]);
  });

  it('pagination and totals leak nothing', async () => {
    const p1 = await call('GET', '/leads?page=1&pageSize=2', W.exB.token);
    const p2 = await call('GET', '/leads?page=2&pageSize=2', W.exB.token);
    expect(p1.body.total).toBe(2);
    expect(ids(p2)).toEqual([]);
    const sum = await call('GET', '/leads/assignment-summary', W.exB.token);
    expect(sum.status).toBe(200);
    expect(sum.body.data.total).toBe(2);
    expect(sum.body.data.unassigned).toBe(0);
  });

  it('another tenant\'s lead is invisible to everyone here, Organization Admin included', async () => {
    for (const t of [W.exA.token, W.admin.token]) {
      expect((await call('GET', `/leads/${other.L.A1.id}`, t)).status).toBe(404);
      expect((await call('GET', `/whatsapp/conversations/${other.L.A1.id}`, t)).status).toBe(404);
      expect(ids(await call('GET', `/leads?pageSize=200&search=Vislead`, t))).not.toContain(other.L.A1.id);
    }
  });
});

// ── A. Additive roles + open-session convergence ────────────────────────────

describe('A. roles are additive; changes reach an open session on the next request', () => {
  it('Sales Executive + Documentation Executive: both retained, original unchanged; duplicate add is idempotent', async () => {
    const me = await W.mkUser('additive', W.sales);
    expect((await W.addRole(W.R.salesExec, me.id)).status).toBe(201);
    const before = await prisma.userRole.findMany({ where: { userId: me.id } });
    // Open session (token minted before the add) has no Documentation access yet.
    expect((await call('GET', '/documentation/cases', me.token)).status).toBe(403);

    expect((await W.addRole(W.R.docExec, me.id)).status).toBe(201);
    expect((await W.addRole(W.R.docExec, me.id)).status).toBe(201);   // duplicate add
    const rows = await prisma.userRole.findMany({ where: { userId: me.id }, orderBy: { roleId: 'asc' } });
    expect(rows.map(r => r.roleId).sort()).toEqual([W.R.salesExec, W.R.docExec].sort());
    expect(rows.find(r => r.roleId === W.R.salesExec)).toEqual(before[0]);   // untouched
    expect((await call('GET', '/documentation/cases', me.token)).status).toBe(200);   // same session

    expect((await W.addRole(W.R.salesMgr, me.id)).status).toBe(201);      // third role
    expect((await prisma.userRole.count({ where: { userId: me.id } }))).toBe(3);
  });

  it('order-independent: Documentation-then-Sales grants the same access as Sales-then-Documentation', async () => {
    const a = await W.mkUser('orderA', W.sales);
    const b = await W.mkUser('orderB', W.sales);
    for (const r of [W.R.salesExec, W.R.docExec]) expect((await W.addRole(r, a.id)).status).toBe(201);
    for (const r of [W.R.docExec, W.R.salesExec]) expect((await W.addRole(r, b.id)).status).toBe(201);
    const me = async (t: string) => Object.keys((await call('GET', '/users/me', t)).body.data.permissions).sort();
    expect(await me(a.token)).toEqual(await me(b.token));
  });

  it('a role added at a wide scope gives no wider lead view; removal is effective next request', async () => {
    const me = await W.mkUser('widen', W.sales);
    expect((await W.addRole(W.R.salesExec, me.id)).status).toBe(201);
    expect((await W.addRole(W.R.docExec, me.id, ScopeType.ORGANIZATION)).status).toBe(201);
    expect(ids(await call('GET', '/leads?pageSize=200', me.token))).toEqual([]);
    expect((await W.removeRole(W.R.docExec, me.id)).status).toBe(204);
    expect((await call('GET', '/documentation/cases', me.token)).status).toBe(403);
    expect((await prisma.userRole.findMany({ where: { userId: me.id } })).map(r => r.roleId)).toEqual([W.R.salesExec]);
  });

  it('Organization Admin + Sales Executive: removing the admin role narrows the same token on its next request', async () => {
    const me = await W.mkUser('adminNarrow', W.sales);
    // DEPARTMENT scope on the surviving role: only the isSystem check keeps it from widening the view.
    expect((await W.addRole(W.R.salesExec, me.id, ScopeType.DEPARTMENT)).status).toBe(201);
    expect((await W.addRole(W.R.orgAdmin, me.id, ScopeType.ORGANIZATION)).status).toBe(201);
    const own = await prisma.lead.create({ data: { tenantId: W.tenantId, firstName: 'Narrow', lastName: 'Own', ownerId: me.id } });
    try {
      const all = ids(await call('GET', '/leads?pageSize=200', me.token));
      expect(all).toEqual(expect.arrayContaining([own.id, W.L.A1.id, W.L.B1.id, W.L.D1.id, W.L.U.id]));
      expect((await call('GET', `/leads/${W.L.B1.id}`, me.token)).status).toBe(200);

      expect((await W.removeRole(W.R.orgAdmin, me.id)).status).toBe(204);
      expect(ids(await call('GET', '/leads?pageSize=200', me.token))).toEqual([own.id]);
      expect((await call('GET', `/leads/${W.L.B1.id}`, me.token)).status).toBe(404);
    } finally {
      await prisma.lead.deleteMany({ where: { id: own.id } });
    }
  });

  it('Sales Manager marker: removing the role drops assigned-by-me leads on the same token\'s next request', async () => {
    const me = await W.mkUser('markerDrop', W.sales);
    expect((await W.addRole(W.R.salesMgr, me.id)).status).toBe(201);
    expect((await W.addRole(W.R.salesExec, me.id)).status).toBe(201);   // keeps lead:view after the removal
    const assigned = await prisma.lead.create({ data: { tenantId: W.tenantId, firstName: 'Marker', lastName: 'Assigned', ownerId: W.exA.id, managerId: me.id } });
    try {
      expect(ids(await call('GET', '/leads?pageSize=200', me.token))).toEqual([assigned.id]);
      expect((await call('GET', `/leads/${assigned.id}`, me.token)).status).toBe(200);

      expect((await W.removeRole(W.R.salesMgr, me.id)).status).toBe(204);
      expect((await call('GET', '/leads?pageSize=200', me.token)).status).toBe(200);
      expect(ids(await call('GET', '/leads?pageSize=200', me.token))).toEqual([]);
      expect((await call('GET', `/leads/${assigned.id}`, me.token)).status).toBe(404);
    } finally {
      await prisma.lead.deleteMany({ where: { id: assigned.id } });
    }
  });

  it('two concurrent adds of the same role leave exactly one UserRole row', async () => {
    const me = await W.mkUser('race', W.sales);
    const rs = await Promise.all([W.addRole(W.R.salesExec, me.id), W.addRole(W.R.salesExec, me.id)]);
    for (const r of rs) expect(r.status).toBeLessThan(500);
    expect(await prisma.userRole.count({ where: { userId: me.id, roleId: W.R.salesExec } })).toBe(1);
  });

  it('no Change Role / role replacement endpoint exists', async () => {
    const r = await call('PUT', `/users/${W.exA.id}/roles`, W.admin.token, { roles: [{ roleId: W.R.docExec, scopeType: 'OWN' }] });
    expect(r.status).toBe(404);
    expect((await prisma.userRole.findMany({ where: { userId: W.exA.id } })).map(x => x.roleId)).toEqual([W.R.salesExec]);
  });
});

// ── E. Writes and bulk endpoints ────────────────────────────────────────────

describe('E. writes and bulk endpoints never act on a lead outside the caller\'s view', () => {
  const row = async (id: string) => (await prisma.lead.findUnique({ where: { id } }))!;
  const ownLead = (ownerId: string, tag: string, extra: Record<string, unknown> = {}) => prisma.lead.create({
    data: { tenantId: W.tenantId, firstName: tag, lastName: 'Write', ownerId, ...extra },
  });

  it('PUT / DELETE / convert / restore / permanent-delete of a foreign lead: 404, nothing changes', async () => {
    const t = W.exB.token;   // DEPARTMENT-scope executive in exA's department
    const before = await row(W.L.A1.id);
    expect((await call('PUT', `/leads/${W.L.A1.id}`, t, { priority: 'HIGH' })).status).toBe(404);
    expect((await call('DELETE', `/leads/${W.L.A1.id}`, t)).status).toBe(404);
    expect((await call('POST', `/leads/${W.L.A1.id}/convert`, t, {
      contact: { firstName: 'x', lastName: 'y' }, opportunity: { title: 't', value: 1 },
    })).status).toBe(404);
    expect((await call('POST', `/leads/${W.L.Adel.id}/restore`, t)).status).toBe(404);
    expect((await call('DELETE', `/leads/${W.L.Adel.id}/permanent`, t)).status).toBe(404);
    expect(JSON.stringify(await row(W.L.A1.id))).toBe(JSON.stringify(before));   // (toEqual on a Prisma row with Decimal fields missed a changed firstName)
    expect((await row(W.L.Adel.id)).deletedAt).not.toBeNull();
  });

  it('bulk delete refuses a mix with a foreign id; restore / permanent-delete act on own ids and skip it', async () => {
    const t = W.exB.token;
    const own = await ownLead(W.exB.id, 'bulkOwn');
    const del = await call('POST', '/leads/bulk-delete', t, { ids: [own.id, W.L.A1.id] });
    expect([del.status, del.body.code]).toEqual([409, 'NOTHING_DELETED']);
    expect((await row(W.L.A1.id)).deletedAt).toBeNull();
    expect((await row(own.id)).deletedAt).toBeNull();
    expect((await call('POST', '/leads/bulk-delete', t, { ids: [own.id] })).body.data.count).toBe(1);
    const res = await call('POST', '/leads/bulk-restore', t, { ids: [own.id, W.L.Adel.id] });
    expect([res.status, res.body.data.count]).toEqual([200, 1]);
    expect((await row(W.L.Adel.id)).deletedAt).not.toBeNull();
    expect((await call('POST', '/leads/bulk-delete', t, { ids: [own.id] })).body.data.count).toBe(1);
    const perm = await call('POST', '/leads/bulk-permanent-delete', t, { ids: [own.id, W.L.Adel.id] });
    expect([perm.status, perm.body.data.count]).toEqual([200, 1]);
    expect(await prisma.lead.findUnique({ where: { id: W.L.Adel.id } })).not.toBeNull();
  });

  it('bulk-assign and its preview never reassign a lead outside the caller\'s view', async () => {
    const t = W.salesMgr.token;   // DEPARTMENT-scope manager: sees A3 (assigned by it), not B1
    expect((await call('POST', '/leads/bulk-assign', t, { mode: 'MANUAL', leadIds: [W.L.B1.id], userId: W.exA.id })).status).toBe(400);
    const mixed = await call('POST', '/leads/bulk-assign', t, { mode: 'MANUAL', leadIds: [W.L.A3.id, W.L.B1.id], userId: W.exA.id });
    expect([mixed.status, mixed.body.data.count]).toEqual([200, 1]);
    expect((await call('POST', '/leads/bulk-assign', t, { mode: 'AUTO', leadIds: [W.L.B1.id], departmentId: W.sales })).status).toBe(400);
    expect((await call('POST', '/leads/bulk-assign/preview', t, { leadIds: [W.L.B1.id], departmentId: W.sales })).status).toBe(400);
    // A Documentation Executive (lead:assign, no doc:case:view-all) cannot assign through a case it cannot see.
    expect((await call('POST', '/leads/bulk-assign', W.docE.token, { mode: 'MANUAL', leadIds: [W.L.B2.id], userId: W.docE.id })).status).toBe(400);
    expect((await row(W.L.B2.id)).ownerId).toBe(W.exB.id);
    const b1 = await row(W.L.B1.id);
    expect([b1.ownerId, b1.managerId]).toEqual([W.exB.id, null]);
    expect((await row(W.L.A3.id)).ownerId).toBe(W.exA.id);
  });

  it('import with overwrite never rewrites a lead outside the caller\'s view', async () => {
    const before = await row(W.L.A2.id);
    const r = await call('POST', '/leads/import', W.exB.token, {
      onDuplicates: 'overwrite', rows: [{ firstName: 'Hijack', lastName: 'Import', email: W.L.A2.email }],
    });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await row(W.L.A2.id))).toBe(JSON.stringify(before));
  });

  it('handoff confirm and opportunity create refuse a lead outside the caller\'s view', async () => {
    const role = await W.mkRole('Sales Handoff', ['lead:view', 'handoff:submit', 'opportunity:create']);
    const me = await W.mkUser('handoff', W.sales);
    expect((await W.addRole(role, me.id, ScopeType.DEPARTMENT)).status).toBe(201);
    const foreign = await ownLead(W.exB.id, 'qualified', { stage: 'QUALIFIED' });
    expect((await call('POST', `/leads/${foreign.id}/handoff/confirm`, me.token, {})).status).toBe(404);
    expect(await prisma.docCase.count({ where: { leadId: foreign.id } })).toBe(0);
    const opp = await call('POST', '/opportunities', me.token, { leadId: foreign.id, title: 'x', value: 1 });
    expect(opp.status).toBe(400);
    expect(JSON.stringify(opp.body)).not.toContain('qualified');
    expect(await prisma.opportunity.count({ where: { leadId: foreign.id } })).toBe(0);
  });
});

describe('F. a lead created or imported without an owner defaults to its non-admin creator', () => {
  const row = (id: string) => prisma.lead.findUnique({ where: { id } });
  const listIds = async (t: string) => ids(await call('GET', '/leads?limit=100', t));
  const byEmail = (email: string) => prisma.lead.findFirst({ where: { tenantId: W.tenantId, email } });

  it('(a) POST /leads with no ownerId: creator owns it and sees it; another executive does not', async () => {
    const email = `fa-${uid().slice(0, 6)}@vis.invalid`;
    const c = await call('POST', '/leads', W.exA.token, { firstName: 'Fa', lastName: 'Created', email });
    expect(c.status).toBe(201);
    const id = c.body.data.id as string;
    expect((await row(id))!.ownerId).toBe(W.exA.id);
    expect(await listIds(W.exA.token)).toContain(id);
    expect((await call('GET', `/leads/${id}`, W.exA.token)).status).toBe(200);
    expect(await listIds(W.exB.token)).not.toContain(id);
    expect((await call('GET', `/leads/${id}`, W.exB.token)).status).toBe(404);
  });

  it('(b) POST /leads/import with no owner column: creator sees the row; another executive does not', async () => {
    const email = `fb-${uid().slice(0, 6)}@vis.invalid`;
    const r = await call('POST', '/leads/import', W.exA.token, { rows: [{ firstName: 'Fb', lastName: 'Imported', email }] });
    expect(r.status).toBe(200);
    const l = (await byEmail(email))!;
    expect(l.ownerId).toBe(W.exA.id);
    expect(await listIds(W.exA.token)).toContain(l.id);
    expect((await call('GET', `/leads/${l.id}`, W.exA.token)).status).toBe(200);
    expect(await listIds(W.exB.token)).not.toContain(l.id);
    expect((await call('GET', `/leads/${l.id}`, W.exB.token)).status).toBe(404);
  });

  it('(c) Sales Manager imports ownerless rows then assigns one: assignee and manager see it, a third executive does not', async () => {
    const e1 = `fc1-${uid().slice(0, 6)}@vis.invalid`, e2 = `fc2-${uid().slice(0, 6)}@vis.invalid`;
    const r = await call('POST', '/leads/import', W.salesMgr.token, { rows: [
      { firstName: 'Fc1', lastName: 'Mgr', email: e1 }, { firstName: 'Fc2', lastName: 'Mgr', email: e2 },
    ] });
    expect(r.status).toBe(200);
    const [l1, l2] = [(await byEmail(e1))!, (await byEmail(e2))!];
    expect(await listIds(W.salesMgr.token)).toEqual(expect.arrayContaining([l1.id, l2.id]));
    const a = await call('POST', '/leads/bulk-assign', W.salesMgr.token, { mode: 'MANUAL', leadIds: [l1.id], userId: W.exA.id });
    expect([a.status, a.body.data.count]).toEqual([200, 1]);
    expect(await listIds(W.exA.token)).toContain(l1.id);
    expect(await listIds(W.salesMgr.token)).toContain(l1.id);     // managerId + marker
    expect(await listIds(W.exB.token)).not.toContain(l1.id);
    expect((await call('GET', `/leads/${l1.id}`, W.exB.token)).status).toBe(404);
    expect(await listIds(W.exA.token)).not.toContain(l2.id);       // the unassigned one stays the manager's
  });

  it('(d) Organization Admin create/import with no owner stays unassigned and distributable (regression guard)', async () => {
    const eC = `fd1-${uid().slice(0, 6)}@vis.invalid`, eI = `fd2-${uid().slice(0, 6)}@vis.invalid`;
    const before = (await call('GET', '/leads/assignment-summary', W.admin.token)).body.data.unassigned as number;
    expect((await call('POST', '/leads', W.admin.token, { firstName: 'Fd1', lastName: 'Adm', email: eC })).status).toBe(201);
    expect((await call('POST', '/leads/import', W.admin.token, { rows: [{ firstName: 'Fd2', lastName: 'Adm', email: eI }] })).status).toBe(200);
    const [c, i] = [(await byEmail(eC))!, (await byEmail(eI))!];
    expect([c.ownerId, i.ownerId]).toEqual([null, null]);
    expect((await call('GET', '/leads/assignment-summary', W.admin.token)).body.data.unassigned).toBe(before + 2);
    const m = await call('POST', '/leads/bulk-assign', W.admin.token, { mode: 'MANUAL', leadIds: [c.id], userId: W.exA.id });
    expect([m.status, m.body.data.count]).toEqual([200, 1]);
    const au = await call('POST', '/leads/bulk-assign', W.admin.token, { mode: 'AUTO', leadIds: [i.id], departmentId: W.sales });
    expect([au.status, au.body.data.count]).toEqual([200, 1]);
    expect((await row(c.id))!.ownerId).toBe(W.exA.id);
    expect((await row(i.id))!.ownerId).not.toBeNull();
  });

  it('(e) non-admin POST /leads with an explicit ownerId of another user → 403, nothing written', async () => {
    for (const ownerId of [W.exB.id, W.salesMgr.id, uid()]) {
      const email = `fe-${uid().slice(0, 6)}@vis.invalid`;
      const c = await call('POST', '/leads', W.exA.token, { firstName: 'Fe', lastName: 'Explicit', email, ownerId });
      expect(c.status).toBe(403);
      expect(await byEmail(email)).toBeNull();
    }
  });

  it('(e2) non-admin POST /leads with ownerId = self → 201 owned by self; ownerId "" → treated as absent (creator owns it)', async () => {
    for (const ownerId of [W.exA.id, '']) {
      const email = `fe2-${uid().slice(0, 6)}@vis.invalid`;
      const c = await call('POST', '/leads', W.exA.token, { firstName: 'Fe2', lastName: 'Self', email, ownerId });
      expect([JSON.stringify(ownerId), c.status]).toEqual([JSON.stringify(ownerId), 201]);
      expect((await row(c.body.data.id))!.ownerId).toBe(W.exA.id);
    }
  });

  it('(e3) Organization Admin may still set any owner on POST /leads; "" → unassigned', async () => {
    const email = `fe3-${uid().slice(0, 6)}@vis.invalid`;
    const c = await call('POST', '/leads', W.admin.token, { firstName: 'Fe3', lastName: 'Adm', email, ownerId: W.exB.id });
    expect(c.status).toBe(201);
    expect((await row(c.body.data.id))!.ownerId).toBe(W.exB.id);
    const blank = await call('POST', '/leads', W.admin.token, { firstName: 'Fe3', lastName: 'Blank', email: `fe3b-${uid().slice(0, 6)}@vis.invalid`, ownerId: '' });
    expect(blank.status).toBe(201);
    expect((await row(blank.body.data.id))!.ownerId).toBeNull();
  });

  it('(f) non-admin import: a row naming any other owner (non-id text, a foreign active user\'s id) is a per-row error, not written; ownerless / self rows land on the importer', async () => {
    const e = [1, 2, 3, 4].map(n => `ff${n}-${uid().slice(0, 6)}@vis.invalid`);
    const r = await call('POST', '/leads/import', W.exA.token, { rows: [
      { firstName: 'Ff1', lastName: 'Imported', email: e[0], ownerId: 'someone@else.invalid' },
      { firstName: 'Ff2', lastName: 'Imported', email: e[1], ownerId: W.exB.id },
      { firstName: 'Ff3', lastName: 'Imported', email: e[2] },
      { firstName: 'Ff4', lastName: 'Imported', email: e[3], ownerId: W.exA.id },
    ] });
    expect(r.status).toBe(200);
    expect(r.body.data.imported).toBe(2);
    expect((r.body.data.errors as any[]).map(x => x.row).sort()).toEqual([1, 2]);
    expect([await byEmail(e[0]!), await byEmail(e[1]!)]).toEqual([null, null]);
    for (const em of [e[2]!, e[3]!]) {
      const l = (await byEmail(em))!;
      expect(l.ownerId).toBe(W.exA.id);
      expect(await listIds(W.exA.token)).toContain(l.id);
    }
    // Only a foreign-owner row → every row failed → the existing 400 summary, nothing written.
    const only = `ff5-${uid().slice(0, 6)}@vis.invalid`;
    const r2 = await call('POST', '/leads/import', W.exA.token, { rows: [{ firstName: 'Ff5', lastName: 'Imported', email: only, ownerId: W.exB.id }] });
    expect([r2.status, r2.body.error?.code]).toEqual([400, 'IMPORT_VALIDATION_FAILED']);
    expect(await byEmail(only)).toBeNull();
  });

  it('(f2) Organization Admin import keeps a row\'s explicit owner (unchanged)', async () => {
    const email = `ff6-${uid().slice(0, 6)}@vis.invalid`;
    const r = await call('POST', '/leads/import', W.admin.token, { rows: [{ firstName: 'Ff6', lastName: 'Imported', email, ownerId: W.exB.id }] });
    expect([r.status, r.body.data.imported]).toEqual([200, 1]);
    expect((await byEmail(email))!.ownerId).toBe(W.exB.id);
  });
});

describe('G. PUT /leads/:id changing the owner needs lead:assign and an active same-tenant owner', () => {
  const row = async (id: string) => (await prisma.lead.findUnique({ where: { id } }))!;
  const mk = (ownerId: string, tag: string) => prisma.lead.create({ data: { tenantId: W.tenantId, firstName: tag, lastName: 'Owner', ownerId } });
  const snap = (l: { ownerId: string | null; managerId: string | null; updatedAt: Date }) => [l.ownerId, l.managerId, l.updatedAt];

  it('(a) lead:edit without lead:assign: changing ownerId → 403, nothing written; same owner / omitted → 200 as before', async () => {
    const l = await mk(W.exA.id, 'Ga');
    const before = await row(l.id);
    for (const ownerId of [W.exB.id, null]) {
      expect((await call('PUT', `/leads/${l.id}`, W.exA.token, { ownerId, firstName: 'Moved' })).status).toBe(403);
    }
    const after = await row(l.id);
    expect([after.firstName, ...snap(after)]).toEqual(['Ga', ...snap(before)]);
    expect((await call('PUT', `/leads/${l.id}`, W.exA.token, { ownerId: W.exA.id, firstName: 'Same' })).status).toBe(200);
    expect((await call('PUT', `/leads/${l.id}`, W.exA.token, { firstName: 'Omitted' })).status).toBe(200);
    expect((await row(l.id)).ownerId).toBe(W.exA.id);
  });

  it('(b) lead:assign holder: non-uuid / unknown / other-tenant / inactive owner → 400, nothing written; active same-tenant user → 200', async () => {
    const l = await mk(W.salesMgr.id, 'Gb');
    const inactive = await W.mkUser('gInactive', W.sales);
    await prisma.user.update({ where: { id: inactive.id }, data: { status: UserStatus.SUSPENDED } });
    const before = await row(l.id);
    for (const ownerId of ['not-a-uuid', '', uid(), other.exA.id, inactive.id]) {
      expect([ownerId, (await call('PUT', `/leads/${l.id}`, W.salesMgr.token, { ownerId })).status]).toEqual([ownerId, 400]);
    }
    expect(snap(await row(l.id))).toEqual(snap(before));
    const ok = await call('PUT', `/leads/${l.id}`, W.salesMgr.token, { ownerId: W.exA.id });
    expect(ok.status).toBe(200);
    expect([(await row(l.id)).ownerId, (await row(l.id)).managerId]).toEqual([W.exA.id, W.salesMgr.id]);
  });

  it('(c) Organization Admin keeps reassigning via PUT; a non-uuid owner is a 400 there too', async () => {
    const l = await mk(W.exA.id, 'Gc');
    expect((await call('PUT', `/leads/${l.id}`, W.admin.token, { ownerId: W.exB.id })).status).toBe(200);
    expect((await row(l.id)).ownerId).toBe(W.exB.id);
    expect((await call('PUT', `/leads/${l.id}`, W.admin.token, { ownerId: 'nope' })).status).toBe(400);
    expect((await row(l.id)).ownerId).toBe(W.exB.id);
  });
});
