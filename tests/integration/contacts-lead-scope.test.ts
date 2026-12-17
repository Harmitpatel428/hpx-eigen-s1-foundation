/**
 * /contacts follows the shared lead filter (HTTP integration: real app, PostgreSQL, no mocks).
 *
 * A lead's main contact mirrors the lead's name/email/phone/company, so a contact with a leadId is
 * lead PII: it is visible/writable only while its parent lead passes the caller's lead filter
 * (non-admin = own leads, whatever scope the contact:* role was granted at). POST/PUT leadId must
 * name a lead in that same view (and tenant). Lead-less contacts are Organization Admin only
 * (2026-12-17): a non-admin cannot list, read, write or create one. A malformed leadId is a 400.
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
const ids = (r: { body: any }) => ((r.body?.data ?? []) as any[]).map(x => x.id as string).sort();

const CONTACT = ['contact:view', 'contact:create', 'contact:edit', 'contact:delete'];

async function mkWorld() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `contacts-scope-${tenantId.slice(0, 8)}` } });
  const mkRole = async (name: string, slugs: string[], isSystem = false) => {
    const r = await prisma.role.create({ data: { tenantId, name, isSystem } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
    if (perms.length !== slugs.length) throw new Error(`missing perms for ${name}`);
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    return r.id;
  };
  const adminRole = await mkRole('Organization Admin', [...CONTACT, 'lead:view', 'lead:delete', 'role:manage'], true);
  // Non-admin granted contact:* at ORGANIZATION scope: the widest a role can be assigned.
  const execRole = await mkRole('Sales Executive', [...CONTACT, 'lead:view', 'lead:delete']);
  // Assigner visibility marker on its own role, so removing it leaves the contact:* role intact.
  const markerRole = await mkRole('Assigner Marker', ['lead:view:assigned-by-me']);
  const mkUser = async (label: string, roleId: string): Promise<{ id: string; token: string }> => {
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
  const mgr = await mkUser('mgr', execRole);
  await prisma.userRole.create({ data: { userId: mgr.id, roleId: markerRole, scopeType: ScopeType.OWN } });
  const mkLead = (tag: string, ownerId: string, extra: { managerId?: string; deletedAt?: Date } = {}) => prisma.lead.create({ data: {
    tenantId, firstName: tag, lastName: 'Ctlead', email: `${tag}-${uid().slice(0, 6)}@ct.invalid`, ownerId, ...extra,
  } });
  const LA = await mkLead('LA', exA.id);
  const LA2 = await mkLead('LA2', exA.id);
  const LB = await mkLead('LB', exB.id);
  // Main contacts are created with ownerId null (as lead.service does), mirroring the lead's PII.
  const mkContact = (tag: string, leadId: string | null) => prisma.contact.create({ data: {
    tenantId, leadId, firstName: tag, lastName: 'Ctcontact', email: `${tag}@ct.invalid`, isMain: !!leadId,
  } });
  const cA = await mkContact('cA', LA.id);
  const cB = await mkContact('cB', LB.id);
  const cFree = await mkContact('cFree', null);
  return { tenantId, admin, exA, exB, mgr, markerRole, LA, LA2, LB, cA, cB, cFree, mkLead, mkContact };
}

let W: Awaited<ReturnType<typeof mkWorld>>;
let other: Awaited<ReturnType<typeof mkWorld>>;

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
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.contact.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 120_000);

const row = (id: string) => prisma.contact.findUnique({ where: { id } });

describe('non-admin (contact:* at ORGANIZATION) — contacts of another user\'s lead are out of reach', () => {
  it('(a) GET /contacts/:id of a foreign lead\'s contact → 404', async () => {
    expect((await call('GET', `/contacts/${W.cB.id}`, W.exA.token)).status).toBe(404);
  });

  it('(b) PUT / DELETE a foreign lead\'s contact → 404, row unchanged and still present', async () => {
    expect((await call('PUT', `/contacts/${W.cB.id}`, W.exA.token, { firstName: 'Hacked' })).status).toBe(404);
    expect((await call('DELETE', `/contacts/${W.cB.id}`, W.exA.token)).status).toBe(404);
    const after = await row(W.cB.id);
    expect(after?.firstName).toBe('cB');
    expect(after?.deletedAt).toBeNull();
  });

  it('(c) GET /contacts lists only own-lead contacts (no lead-less ones); ?leadId=<foreign> is empty; totals match', async () => {
    const list = await call('GET', '/contacts?pageSize=200', W.exA.token);
    expect(list.status).toBe(200);
    expect(ids(list)).toEqual([W.cA.id]);
    expect(list.body.total).toBe(1);
    const searched = await call('GET', '/contacts?pageSize=200&search=Ctcontact', W.exA.token);
    expect(ids(searched)).toEqual([W.cA.id]);
    expect(searched.body.total).toBe(1);
    const foreign = await call('GET', `/contacts?leadId=${W.LB.id}`, W.exA.token);
    expect(foreign.status).toBe(200);
    expect(ids(foreign)).toEqual([]);
    expect(foreign.body.total).toBe(0);
    const crossTenant = await call('GET', `/contacts?leadId=${other.LA.id}`, W.exA.token);
    expect(ids(crossTenant)).toEqual([]);
  });

  it('(d) POST /contacts with a foreign or cross-tenant leadId → 404, nothing written', async () => {
    for (const leadId of [W.LB.id, other.LA.id]) {
      const r = await call('POST', '/contacts', W.exA.token, { firstName: 'Inject', lastName: `x-${leadId.slice(0, 6)}`, leadId });
      expect(r.status).toBe(404);
      expect(await prisma.contact.count({ where: { lastName: `x-${leadId.slice(0, 6)}` } })).toBe(0);
    }
  });

  it('(e) PUT /contacts/:ownId re-pointing leadId to a foreign lead → 404, unchanged', async () => {
    for (const leadId of [W.LB.id, other.LA.id]) {
      expect((await call('PUT', `/contacts/${W.cA.id}`, W.exA.token, { leadId, firstName: 'Moved' })).status).toBe(404);
    }
    const after = await row(W.cA.id);
    expect(after?.leadId).toBe(W.LA.id);
    expect(after?.firstName).toBe('cA');
  });

  it('cross-tenant contact id → 404 on every id route', async () => {
    const id = other.cA.id;
    expect((await call('GET', `/contacts/${id}`, W.exA.token)).status).toBe(404);
    expect((await call('PUT', `/contacts/${id}`, W.exA.token, { firstName: 'X' })).status).toBe(404);
    expect((await call('DELETE', `/contacts/${id}`, W.exA.token)).status).toBe(404);
  });
});

describe('positive cells — own lead, Organization Admin, lead-less contacts', () => {
  it('owner reads, edits, re-points within own leads, creates and deletes contacts of its own lead', async () => {
    expect((await call('GET', `/contacts/${W.cA.id}`, W.exA.token)).status).toBe(200);
    const own = await call('GET', `/contacts?leadId=${W.LA.id}`, W.exA.token);
    expect(ids(own)).toEqual([W.cA.id]);
    const created = await call('POST', '/contacts', W.exA.token, { firstName: 'New', lastName: 'Ctcontact', leadId: W.LA.id });
    expect(created.status).toBe(201);
    const moved = await call('PUT', `/contacts/${created.body.id}`, W.exA.token, { leadId: W.LA2.id, title: 'CFO' });
    expect(moved.status).toBe(200);
    expect(moved.body.leadId).toBe(W.LA2.id);
    expect((await call('DELETE', `/contacts/${created.body.id}`, W.exA.token)).status).toBe(204);
    expect((await row(created.body.id))?.deletedAt).not.toBeNull();
  });

  it('Organization Admin keeps tenant-wide access (list, read, write, POST on any lead)', async () => {
    const list = await call('GET', '/contacts?pageSize=200', W.admin.token);
    expect(ids(list)).toEqual(expect.arrayContaining([W.cA.id, W.cB.id, W.cFree.id]));
    expect(ids(list)).not.toContain(other.cA.id);
    expect((await call('GET', `/contacts/${W.cB.id}`, W.admin.token)).status).toBe(200);
    expect((await call('PUT', `/contacts/${W.cB.id}`, W.admin.token, { title: 'Admin edit' })).status).toBe(200);
    const created = await call('POST', '/contacts', W.admin.token, { firstName: 'Adm', lastName: 'Ctcontact', leadId: W.LB.id });
    expect(created.status).toBe(201);
    expect((await call('POST', '/contacts', W.admin.token, { firstName: 'Adm', lastName: 'Xt', leadId: other.LA.id })).status).toBe(404);
  });

  it('lead-less contacts are Organization Admin only: non-admin list/read/PUT/DELETE miss them (404), POST without leadId → 400', async () => {
    const before = await row(W.cFree.id);
    expect((await call('GET', `/contacts/${W.cFree.id}`, W.exB.token)).status).toBe(404);
    expect(ids(await call('GET', '/contacts?pageSize=200', W.exB.token))).not.toContain(W.cFree.id);
    expect((await call('PUT', `/contacts/${W.cFree.id}`, W.exA.token, { title: 'peer edit' })).status).toBe(404);
    expect((await call('DELETE', `/contacts/${W.cFree.id}`, W.exA.token)).status).toBe(404);
    expect(await row(W.cFree.id)).toEqual(before);
    for (const body of [{ firstName: 'Loose', lastName: 'Ctnolead' }, { firstName: 'Loose', lastName: 'Ctnolead', leadId: null }]) {
      expect((await call('POST', '/contacts', W.exB.token, body)).status).toBe(400);
    }
    expect(await prisma.contact.count({ where: { lastName: 'Ctnolead' } })).toBe(0);
    // A non-admin cannot unlink its own contact into a lead-less one either.
    expect((await call('PUT', `/contacts/${W.cA.id}`, W.exA.token, { leadId: null })).status).toBe(400);
    expect((await row(W.cA.id))?.leadId).toBe(W.LA.id);
  });

  it('Organization Admin keeps lead-less contacts (list, read, create, edit, unlink)', async () => {
    expect((await call('GET', `/contacts/${W.cFree.id}`, W.admin.token)).status).toBe(200);
    expect(ids(await call('GET', '/contacts?pageSize=200', W.admin.token))).toContain(W.cFree.id);
    const created = await call('POST', '/contacts', W.admin.token, { firstName: 'Loose', lastName: 'Ctcontact' });
    expect([created.status, created.body.leadId]).toEqual([201, null]);
    expect((await call('PUT', `/contacts/${created.body.id}`, W.admin.token, { title: 'admin edit' })).status).toBe(200);
    const linked = await call('POST', '/contacts', W.admin.token, { firstName: 'Unl', lastName: 'Ctcontact', leadId: W.LB.id });
    const unlinked = await call('PUT', `/contacts/${linked.body.id}`, W.admin.token, { leadId: null });
    expect([unlinked.status, unlinked.body.leadId]).toEqual([200, null]);
  });

  it('empty or malformed leadId (body or ?leadId=) → 400, never 500, for non-admin and admin; nothing written', async () => {
    for (const t of [W.exA.token, W.admin.token]) {
      for (const leadId of ['', 'not-a-uuid', 42]) {
        expect([leadId, (await call('POST', '/contacts', t, { firstName: 'Bad', lastName: 'Ctbadlead', leadId })).status]).toEqual([leadId, 400]);
        expect([leadId, (await call('PUT', `/contacts/${W.cA.id}`, t, { leadId, firstName: 'Bad' })).status]).toEqual([leadId, 400]);
      }
      for (const q of ['leadId=', 'leadId=not-a-uuid', `leadId=${W.LA.id}&leadId=${W.LA.id}`]) {
        expect([q, (await call('GET', `/contacts?${q}`, t)).status]).toEqual([q, 400]);
      }
    }
    expect(await prisma.contact.count({ where: { lastName: 'Ctbadlead' } })).toBe(0);
    const after = await row(W.cA.id);
    expect([after?.leadId, after?.firstName]).toEqual([W.LA.id, 'cA']);
  });
});

describe('fix round 1 — purge, unlink, assigner marker', () => {
  it('a purged lead\'s contacts do not become tenant-readable lead-less rows (single purge by owner, bulk purge by admin)', async () => {
    const del = new Date();
    const own = await W.mkLead('P1', W.exA.id, { deletedAt: del });
    const bulk = await W.mkLead('P2', W.exA.id, { deletedAt: del });
    const c1 = await W.mkContact('cP1', own.id);
    const c2 = await W.mkContact('cP2', bulk.id);
    expect((await call('DELETE', `/leads/${own.id}/permanent`, W.exA.token)).status).toBe(204);
    expect((await call('POST', '/leads/bulk-permanent-delete', W.admin.token, { ids: [bulk.id] })).status).toBe(200);
    expect(await prisma.lead.count({ where: { id: { in: [own.id, bulk.id] } } })).toBe(0);
    for (const c of [c1, c2]) {
      expect((await call('GET', `/contacts/${c.id}`, W.exB.token)).status).toBe(404);
      expect((await row(c.id))?.deletedAt).not.toBeNull();
    }
    const list = await call('GET', '/contacts?pageSize=200', W.exB.token);
    expect(ids(list)).not.toContain(c1.id);
    expect(ids(list)).not.toContain(c2.id);
  });

  it('PUT /contacts/:foreignId { leadId: null } → 400 (non-admins cannot unlink) and the contact keeps its leadId', async () => {
    expect((await call('PUT', `/contacts/${W.cB.id}`, W.exA.token, { leadId: null })).status).toBe(400);
    expect((await row(W.cB.id))?.leadId).toBe(W.LB.id);
  });

  it('assigner (lead:view:assigned-by-me) sees/edits contacts of a lead it assigned, and loses them when the marker role is removed', async () => {
    const lead = await W.mkLead('M1', W.exB.id, { managerId: W.mgr.id });
    const c = await W.mkContact('cM1', lead.id);
    expect((await call('GET', `/contacts/${c.id}`, W.mgr.token)).status).toBe(200);
    expect(ids(await call('GET', `/contacts?leadId=${lead.id}`, W.mgr.token))).toEqual([c.id]);
    expect((await call('PUT', `/contacts/${c.id}`, W.mgr.token, { title: 'by assigner' })).status).toBe(200);
    expect((await call('DELETE', `/roles/${W.markerRole}/users/${W.mgr.id}`, W.admin.token)).status).toBe(204);
    expect((await call('GET', `/contacts/${c.id}`, W.mgr.token)).status).toBe(404);
    expect(ids(await call('GET', `/contacts?leadId=${lead.id}`, W.mgr.token))).toEqual([]);
    expect((await call('PUT', `/contacts/${c.id}`, W.mgr.token, { title: 'after removal' })).status).toBe(404);
    expect((await row(c.id))?.title).toBe('by assigner');
  });
});
