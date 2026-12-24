/**
 * Lead visibility for Documentation users, before and after a Sales → Documentation role change
 * (HTTP integration: the real app, every router + auth/permission middleware, PostgreSQL, no mocks).
 *
 * Policy under test: an OWN-scope caller sees only leads in its own scope on EVERY lead-serving
 * endpoint (a search or filter can only narrow it), and a Documentation caller without
 * doc:case:view-all sees only the cases whose lead it is assigned to (Lead.ownerId — what the
 * Documentation "Assign" action writes). A DocCase.assignedTo self-claim from accepting a handoff
 * stops counting once the lead is assigned to someone. Lead.managerId (who assigned the lead) widens
 * OWN scope only while the caller currently holds a role granting lead:view:assigned-by-me (Sales
 * Manager). Role changes go through the real roles API and take effect on the next request of an
 * already-open session.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType, DocCaseStatus, LeadActivityType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { buildOwnerFilter, ScopeType as Scope } from '../../src/utils/scope.helper';
import { newCaseCode, writeCaseNumber } from '../../src/domain/caseNumber';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
let server: http.Server;
let baseUrl: string;
let tenantId: string;
const uid = () => crypto.randomUUID();
const pw = bcryptjs.hashSync('Password1!', 4);

const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.9`; };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function session(userId: string) {
  const sessionId = uid();
  await prisma.session.create({ data: {
    id: sessionId, userId, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
    ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
  } });
  return jwt.sign({ sessionId, userId, tenantId }, JWT_SECRET, { expiresIn: '1h' });
}

async function mkRole(name: string, slugs: string[]) {
  const r = await prisma.role.create({ data: { tenantId, name } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  if (perms.length !== slugs.length) throw new Error(`missing perms for ${name}`);
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
  return r.id;
}

type U = { id: string; token: string; label: string };
async function mkUser(label: string, departmentId: string): Promise<U> {
  const u = await prisma.user.create({ data: {
    id: uid(), tenantId, email: `${label}-${uid().slice(0, 6)}@test.invalid`, password: pw,
    status: UserStatus.ACTIVE, firstName: label, departmentId,
  } });
  return { id: u.id, token: await session(u.id), label };
}

const ids = (r: { body: any }) => (r.body.data as any[]).map(x => x.id as string).sort();
const leadIdsOfActivities = (r: { body: any }) => [...new Set((r.body.data as any[]).map(a => a.leadId as string))].sort();

// ── fixture ─────────────────────────────────────────────────────────────────
let R: Record<'admin' | 'salesMgr' | 'salesExec' | 'docMgr' | 'docExec', string>;
let admin: U, docMgr: U, docExecB: U, salesExec: U, salesMgr: U;
let deptId: string;
const assignRole = (roleId: string, userId: string, scopeType = 'OWN') =>
  call('POST', `/roles/${roleId}/users`, admin.token, { userId, scopeType });
const unassignRole = (roleId: string, userId: string) => call('DELETE', `/roles/${roleId}/users/${userId}`, admin.token);

async function mkLead(tag: string, ownerId: string | null) {
  const l = await prisma.lead.create({ data: { tenantId, firstName: tag, lastName: 'Matrixlead', company: `${tag} Co`, ownerId } });
  await prisma.leadActivity.create({ data: { tenantId, leadId: l.id, type: LeadActivityType.LEAD_CREATED, subject: `${tag} created` } });
  await prisma.leadNote.create({ data: { tenantId, leadId: l.id, authorId: admin.id, content: `${tag} note` } });
  return l.id;
}
const mkCase = async (leadId: string, status: DocCaseStatus = DocCaseStatus.ACTIVE) =>
  (await prisma.docCase.create({ data: {
    tenantId, leadId, createdBy: salesExec.id, status,
    ...(status === DocCaseStatus.INCOMING ? { handoffState: 'HANDED_OFF' as const } : {}),
  } })).id;
/** Documentation "Assign" — the real bulk-assign API, called by the Doc Manager. */
async function docAssign(leadIds: string[], userId: string) {
  const r = await call('POST', '/leads/bulk-assign', docMgr.token, { mode: 'MANUAL', leadIds, userId });
  expect(r.status).toBe(200);
}

/** Leads/cases the identity must see, and a lead+case owned by someone else in the department. */
type World = { me: U; ownLead: string; ownCase: string; foreignLead: string; foreignCase: string; claimedCase: string; claimedLead: string };

/**
 * Builds the department state for one Documentation identity: it owns one lead+case; docExecB
 * owns another; and it accepted an incoming handoff (DocCase.assignedTo = it) whose lead the
 * Doc Manager then assigned to docExecB.
 */
async function world(me: U): Promise<World> {
  const ownLead = await mkLead(`${me.label}-own`, null);
  const foreignLead = await mkLead(`${me.label}-foreign`, null);
  const claimedLead = await mkLead(`${me.label}-claimed`, null);
  const ownCase = await mkCase(ownLead);
  const foreignCase = await mkCase(foreignLead);
  const claimedCase = await mkCase(claimedLead, DocCaseStatus.INCOMING);
  await docAssign([ownLead], me.id);
  await docAssign([foreignLead], docExecB.id);
  expect((await call('POST', `/cases/${claimedCase}/handoff/accept`, me.token)).status).toBe(200);
  await docAssign([claimedLead], docExecB.id);
  return { me, ownLead, ownCase, foreignLead, foreignCase, claimedCase, claimedLead };
}

/** Assertions every Documentation identity must satisfy for leads/cases it does not own. */
async function expectNoForeignLeadLeak(w: World) {
  const t = w.me.token;
  const foreign = [w.foreignLead, w.claimedLead];
  const list = await call('GET', '/leads?pageSize=200', t);
  expect(list.status).toBe(200);
  expect(ids(list)).toContain(w.ownLead);
  for (const f of foreign) expect(ids(list)).not.toContain(f);

  const searched = await call('GET', '/leads?pageSize=200&search=Matrixlead', t);
  expect(searched.status).toBe(200);
  expect(ids(searched)).toEqual(ids(list));              // search can only narrow
  expect(searched.body.total).toBe(list.body.total);     // totals do not leak either

  const exported = await call('GET', '/leads/export?search=Matrixlead', t);
  expect(exported.status).toBe(200);
  expect(ids(exported)).toEqual(ids(list));

  const counts = await call('GET', '/leads/stage-counts?search=Matrixlead', t);
  expect(Object.values(counts.body.data as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(list.body.total);

  const acts = await call('GET', '/lead-activities?pageSize=200', t);
  const actsSearched = await call('GET', '/lead-activities?pageSize=200&search=Matrixlead', t);
  expect(actsSearched.status).toBe(200);
  for (const f of foreign) expect(leadIdsOfActivities(actsSearched)).not.toContain(f);
  expect(actsSearched.body.total).toBe(acts.body.total);

  for (const f of foreign) {
    expect((await call('GET', `/leads/${f}`, t)).status).toBe(404);
    expect((await call('GET', `/leads/${f}/contacts`, t)).status).toBe(404);
    expect((await call('GET', `/leads/${f}/notes`, t)).status).toBe(404);
    expect((await call('GET', `/leads/${f}/phones`, t)).status).toBe(404);
  }
  expect((await call('GET', `/leads/${w.ownLead}`, t)).status).toBe(200);
}

/** Documentation queue for a caller WITHOUT doc:case:view-all. */
async function expectOwnCasesOnly(w: World) {
  const t = w.me.token;
  const q = await call('GET', '/documentation/cases?pageSize=100', t);
  expect(q.status).toBe(200);
  expect(ids(q)).toEqual([w.ownCase]);
  expect(q.body.total).toBe(1);
  const qs = await call('GET', '/documentation/cases?pageSize=100&search=Matrixlead', t);
  expect(ids(qs)).toEqual([w.ownCase]);
  expect((await call('GET', `/documentation/cases/${w.ownCase}`, t)).status).toBe(200);
  expect((await call('GET', `/documentation/cases/${w.foreignCase}`, t)).status).toBe(404);
  expect((await call('GET', `/documentation/cases/${w.claimedCase}`, t)).status).toBe(404);
  const dash = await call('GET', '/documentation/dashboard', t);
  expect(dash.body.data.totalCases).toBe(1);
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: `docexec-vis-${tenantId.slice(0, 8)}` } });
  // One department for everyone: users with none are auto-placed in the tenant's first one
  // (auth.router.ts), so in practice "the department" is shared.
  deptId = (await prisma.department.create({ data: { tenantId, name: 'Administration' } })).id;
  // Role permissions mirror the presets (src/domain/preset-roles.ts); the Documentation
  // Executive is tenant-defined, so it mirrors a real tenant's (lead:view + lead:assign + doc + handoff).
  R = {
    admin: await mkRole('Org Admin (test)', ['role:manage', 'lead:view', 'lead:assign', 'lead:create', 'lead:edit', 'lead:delete', 'lead:view:assigned-by-me', 'user:view', 'doc:view', 'lead:receive:documentation', 'doc:case:view-all', 'handoff:accept']),
    salesMgr: await mkRole('Sales Manager', ['lead:view', 'lead:create', 'lead:edit', 'lead:delete', 'lead:assign', 'lead:view:assigned-by-me', 'user:view']),
    salesExec: await mkRole('Sales Executive', ['lead:view', 'lead:create', 'lead:edit']),
    docMgr: await mkRole('Documentation Manager', ['lead:view', 'lead:assign', 'doc:view', 'lead:receive:documentation', 'doc:case:view-all', 'handoff:accept']),
    docExec: await mkRole('Documentation Executive', ['lead:view', 'lead:assign', 'doc:view', 'lead:receive:documentation', 'handoff:accept']),
  };
  admin = await mkUser('admin', deptId);
  await prisma.userRole.create({ data: { userId: admin.id, roleId: R.admin, scopeType: ScopeType.ORGANIZATION } });
  docMgr = await mkUser('docMgr', deptId);
  docExecB = await mkUser('docExecB', deptId);
  salesExec = await mkUser('salesExec', deptId);
  salesMgr = await mkUser('salesMgr', deptId);
  expect((await assignRole(R.docMgr, docMgr.id)).status).toBe(201);
  expect((await assignRole(R.docExec, docExecB.id)).status).toBe(201);
  expect((await assignRole(R.salesExec, salesExec.id)).status).toBe(201);
  expect((await assignRole(R.salesMgr, salesMgr.id)).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  if (tenantId) {
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCaseEvent.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadNote.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadActivity.deleteMany({ where: { tenantId } }).catch(() => {});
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
}, 60_000);

// ── matrix ──────────────────────────────────────────────────────────────────

/** Sales-era identity: `from` role, the token opened while still in Sales, then the role change. */
async function transitioned(label: string, from: 'salesMgr' | 'salesExec', to: 'docMgr' | 'docExec', removeOld: boolean) {
  const me = await mkUser(label, deptId);
  expect((await assignRole(R[from], me.id)).status).toBe(201);
  // Sales era: a Sales Manager assigns its own lead to a Sales Executive (Lead.managerId = them). A non-admin
  // can assign only leads it can see, so the lead starts as the manager's own.
  if (from === 'salesMgr') {
    const salesLead = await mkLead(`${label}-salesera`, me.id);
    expect((await call('POST', '/leads/bulk-assign', me.token, { mode: 'MANUAL', leadIds: [salesLead], userId: salesExec.id })).status).toBe(200);
  }
  // The Members page "Assign Role" is additive; OrgManagement can also remove the old role.
  expect((await assignRole(R[to], me.id)).status).toBe(201);
  if (removeOld) expect((await unassignRole(R[from], me.id)).status).toBe(204);
  return me; // same token as before the change: no re-login
}

describe('Documentation Executive — never reassigned', () => {
  it('sees only its own leads on every lead endpoint, and only its own cases', async () => {
    const w = await world(await (async () => {
      const me = await mkUser('pureExec', deptId);
      expect((await assignRole(R.docExec, me.id)).status).toBe(201);
      return me;
    })());
    await expectNoForeignLeadLeak(w);
    await expectOwnCasesOnly(w);
  });
});

describe('GET /cases/search — knowing a case number is not access', () => {
  it('an executive finds only its own case by number; the Documentation Manager finds any', async () => {
    const me = await mkUser('searchExec', deptId);
    expect((await assignRole(R.docExec, me.id)).status).toBe(201);
    const w = await world(me);
    const num: Record<string, string> = {};
    for (const id of [w.ownCase, w.foreignCase, w.claimedCase]) {
      num[id] = writeCaseNumber('HPX', newCaseCode());
      await prisma.docCase.update({ where: { id }, data: { caseNumber: num[id] } });
    }
    const find = async (id: string, token: string) => {
      const r = await call('GET', `/cases/search?caseNumber=${num[id]}`, token);
      expect(r.status).toBe(200);
      return ids(r);
    };
    expect(await find(w.ownCase, me.token)).toEqual([w.ownCase]);
    expect(await find(w.foreignCase, me.token)).toEqual([]);
    expect(await find(w.claimedCase, me.token)).toEqual([]);
    expect(await find(w.foreignCase, docMgr.token)).toEqual([w.foreignCase]);
  });
});

describe('Case view lead panel — case-context reads follow case visibility', () => {
  const panel = (leadId: string, caseId: string, token: string) => Promise.all([
    call('GET', `/leads/${leadId}?caseId=${caseId}`, token),
    call('GET', `/leads/${leadId}/contacts?caseId=${caseId}`, token),
    call('GET', `/leads/${leadId}/wa-channels?caseId=${caseId}`, token),
  ]).then(rs => rs.map(r => r.status));

  it('Doc Manager opens a handed-off case → panel visible; unassigned Doc Exec → denied', async () => {
    const handedOff = await mkLead('handoff-panel', salesExec.id); // still owned by Sales
    const caseId = await mkCase(handedOff);
    // Doc Manager: doc:case:view-all, not the lead's owner or assigner.
    expect((await call('GET', `/leads/${handedOff}`, docMgr.token)).status).toBe(404); // no case context
    expect(await panel(handedOff, caseId, docMgr.token)).toEqual([200, 200, 200]);
    // Unassigned Doc Exec: the case is not visible to it.
    expect(await panel(handedOff, caseId, docExecB.token)).toEqual([404, 404, 404]);
    // Naming a case it CAN see does not open a different lead.
    const bLead = await mkLead('handoff-panel-b', null);
    const bCase = await mkCase(bLead);
    await docAssign([bLead], docExecB.id);
    expect(await panel(bLead, bCase, docExecB.token)).toEqual([200, 200, 200]);
    expect(await panel(handedOff, bCase, docExecB.token)).toEqual([404, 404, 404]);
    expect(await panel(handedOff, 'not-a-uuid', docExecB.token)).toEqual([404, 404, 404]);
  });
});

describe('Documentation Manager — never reassigned', () => {
  it('sees the full Documentation queue (doc:case:view-all) and a search never widens its lead list', async () => {
    const me = await mkUser('pureMgr', deptId);
    expect((await assignRole(R.docMgr, me.id)).status).toBe(201);
    const stray = await mkLead('pureMgr-stray', salesExec.id); // not assigned by this manager
    const q = await call('GET', '/documentation/cases?pageSize=100', me.token);
    expect(q.status).toBe(200);
    expect(q.body.total).toBe(await prisma.docCase.count({ where: { tenantId, deletedAt: null } }));
    const list = await call('GET', '/leads?pageSize=200', me.token);
    const searched = await call('GET', '/leads?pageSize=200&search=Matrixlead', me.token);
    expect(ids(list)).not.toContain(stray);
    expect(ids(searched)).not.toContain(stray);
    expect((await call('GET', `/leads/${stray}`, me.token)).status).toBe(404);
  });
});

describe.each([
  ['SalesMgr→DocExec', 'salesMgr', 'docExec'],
  ['SalesExec→DocExec', 'salesExec', 'docExec'],
] as const)('%s', (label, from, to) => {
  it.each([[false], [true]])('removeOldRole=%s: own leads only, own cases only (same session, no re-login)', async (removeOld) => {
    const me = await transitioned(`${label}-${removeOld}`, from, to, removeOld);
    const w = await world(me);
    await expectNoForeignLeadLeak({ ...w, foreignLead: w.foreignLead, claimedLead: w.claimedLead });
    await expectOwnCasesOnly(w);
  });
});

describe.each([
  ['SalesMgr→DocMgr', 'salesMgr', 'docMgr'],
  ['SalesExec→DocMgr', 'salesExec', 'docMgr'],
] as const)('%s', (label, from, to) => {
  it.each([[false], [true]])('removeOldRole=%s: full Documentation queue, search never widens leads', async (removeOld) => {
    const me = await transitioned(`${label}-${removeOld}`, from, to, removeOld);
    const stray = await mkLead(`${label}-${removeOld}-stray`, docExecB.id);
    const q = await call('GET', '/documentation/cases?pageSize=100', me.token);
    expect(q.status).toBe(200);
    expect(q.body.total).toBe(await prisma.docCase.count({ where: { tenantId, deletedAt: null } }));
    expect(ids(await call('GET', '/leads?pageSize=200&search=Matrixlead', me.token))).not.toContain(stray);
    expect((await call('GET', `/leads/${stray}`, me.token)).status).toBe(404);
  });
});

// Lead.managerId is attribution history (who assigned the lead), not an access grant: it widens OWN
// scope only while the caller's CURRENT roles include assigner visibility (Sales Manager).
describe('Sales-era assignments after the move', () => {
  it('SalesMgr→DocExec keeps the leads it assigned only while it still holds Sales Manager (same session)', async () => {
    const me = await mkUser('residue', deptId);
    expect((await assignRole(R.salesMgr, me.id)).status).toBe(201);
    const salesLead = await mkLead('residue-salesera', me.id);
    expect((await call('POST', '/leads/bulk-assign', me.token, { mode: 'MANUAL', leadIds: [salesLead], userId: salesExec.id })).status).toBe(200);
    expect((await assignRole(R.docExec, me.id)).status).toBe(201);
    // Still a Sales Manager too (Members page is additive): assigner visibility stays.
    expect(ids(await call('GET', '/leads?pageSize=200', me.token))).toContain(salesLead);
    // Sales Manager removed: the very next request on the same session drops it everywhere.
    expect((await unassignRole(R.salesMgr, me.id)).status).toBe(204);
    expect(ids(await call('GET', '/leads?pageSize=200', me.token))).not.toContain(salesLead);
    expect(ids(await call('GET', '/leads?pageSize=200&search=Matrixlead', me.token))).not.toContain(salesLead);
    expect(leadIdsOfActivities(await call('GET', '/lead-activities?pageSize=200', me.token))).not.toContain(salesLead);
    expect((await call('GET', `/leads/${salesLead}`, me.token)).status).toBe(404);
    expect((await call('GET', `/leads/${salesLead}/contacts`, me.token)).status).toBe(404);
    expect((await call('GET', `/leads/${salesLead}/notes`, me.token)).status).toBe(404);
    // Attribution is kept, not cleared.
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: salesLead } })).managerId).toBe(me.id);
  });
});

describe('Sales regression', () => {
  it('Sales Executive: own leads only, search never widens, no Documentation access', async () => {
    const own = await mkLead('se-own', salesExec.id);
    const other = await mkLead('se-other', docExecB.id);
    const list = await call('GET', '/leads?pageSize=200', salesExec.token);
    const searched = await call('GET', '/leads?pageSize=200&search=Matrixlead', salesExec.token);
    expect(ids(list)).toContain(own);
    expect(ids(list)).not.toContain(other);
    expect(ids(searched)).toEqual(ids(list));
    expect((await call('GET', '/documentation/cases', salesExec.token)).status).toBe(403);
  });

  it('Sales Manager: own + leads it assigned (delegation), search never widens', async () => {
    const assigned = await mkLead('sm-assigned', salesMgr.id);
    expect((await call('POST', '/leads/bulk-assign', salesMgr.token, { mode: 'MANUAL', leadIds: [assigned], userId: salesExec.id })).status).toBe(200);
    const other = await mkLead('sm-other', docExecB.id);
    const list = await call('GET', '/leads?pageSize=200', salesMgr.token);
    const searched = await call('GET', '/leads?pageSize=200&search=Matrixlead', salesMgr.token);
    expect(ids(list)).toContain(assigned);
    expect(ids(list)).not.toContain(other);
    expect(ids(searched)).toEqual(ids(list));
  });
});

describe('Sales Manager assigner visibility (regression)', () => {
  it('a current Sales Manager still lists, searches and opens the leads it assigned', async () => {
    const assigned = await mkLead('sm-reg-assigned', salesMgr.id);
    expect((await call('POST', '/leads/bulk-assign', salesMgr.token, { mode: 'MANUAL', leadIds: [assigned], userId: salesExec.id })).status).toBe(200);
    expect(ids(await call('GET', '/leads?pageSize=200', salesMgr.token))).toContain(assigned);
    expect(ids(await call('GET', '/leads?pageSize=200&search=sm-reg-assigned', salesMgr.token))).toEqual([assigned]);
    expect((await call('GET', `/leads/${assigned}`, salesMgr.token)).status).toBe(200);
    expect((await call('GET', `/leads/${assigned}/contacts`, salesMgr.token)).status).toBe(200);
    expect((await call('GET', `/leads/${assigned}/notes`, salesMgr.token)).status).toBe(200);
    expect(leadIdsOfActivities(await call('GET', '/lead-activities?pageSize=200', salesMgr.token))).toContain(assigned);
  });
});

describe('Live role change on an already-open session', () => {
  it('removing the Documentation role denies the very next request', async () => {
    const me = await mkUser('liveExec', deptId);
    expect((await assignRole(R.docExec, me.id)).status).toBe(201);
    expect((await call('GET', '/documentation/cases', me.token)).status).toBe(200);
    expect((await unassignRole(R.docExec, me.id)).status).toBe(204);
    expect((await call('GET', '/documentation/cases', me.token)).status).toBe(403);
    expect((await call('GET', '/leads', me.token)).status).toBe(403);
  });
});

describe('Unknown or malformed identity fails closed', () => {
  it('no role → 403; soft-deleted role → 403; bad token → 401', async () => {
    const none = await mkUser('noRole', deptId);
    expect((await call('GET', '/leads', none.token)).status).toBe(403);
    expect((await call('GET', '/documentation/cases', none.token)).status).toBe(403);
    const ghostRole = await mkRole('Ghost', ['lead:view', 'doc:view']);
    const ghost = await mkUser('ghost', deptId);
    expect((await assignRole(ghostRole, ghost.id)).status).toBe(201);
    await prisma.role.update({ where: { id: ghostRole }, data: { deletedAt: new Date() } });
    expect((await call('GET', '/leads', ghost.token)).status).toBe(403);
    expect((await call('GET', '/documentation/cases', ghost.token)).status).toBe(403);
    expect((await call('GET', '/leads', 'not-a-jwt')).status).toBe(401);
  });

  it('an unrecognised scope value matches no lead (never "all leads")', async () => {
    await mkLead('scope-probe', docExecB.id);
    const filter = await buildOwnerFilter('BOGUS' as Scope, admin.id, null, null, prisma, true);
    expect(await prisma.lead.count({ where: { tenantId, ...filter } })).toBe(0);
  });
});
