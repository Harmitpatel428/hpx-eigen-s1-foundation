/**
 * Property / metamorphic: effective access == policy(CURRENT role rows, CURRENT ownership), after EVERY
 * role change, on an open session, on every endpoint family.
 *
 * Seeded random sequences of add / remove / transition (incl. department moves, stale `from`, idempotent
 * retries and concurrent transitions) are applied to one subject through the real APIs. After each step
 * an independent oracle — plain reads of UserRole/Role/Lead/DocCase rows + the policy written out below,
 * sharing no code with the app — predicts what the subject's ORIGINAL token must see, and the suite
 * compares it with: GET /leads (ids + total), GET /leads/:id for every lead, GET /lead-activities,
 * GET /documentation/cases, GET /documentation/cases/:id for every case.
 * Plus a deterministic transition matrix over every preset pair, and tenant isolation.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus, DocCaseStatus, LeadActivityType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import app from '../../src/app';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
let server: http.Server;
let base: string;
const tenants: string[] = [];

// ── the policy, written out independently of src/ ───────────────────────────
const RANK: Record<ScopeType, number> = { OWN: 1, TEAM: 2, DEPARTMENT: 3, ORGANIZATION: 4 };
const ALL: ScopeType[] = ['OWN', 'TEAM', 'DEPARTMENT', 'ORGANIZATION'];
const PRESETS: Record<string, { slugs: string[]; allowed: ScopeType[] }> = {
  salesExec: { slugs: ['lead:view', 'lead:create', 'lead:edit'], allowed: ['OWN'] },
  salesMgr: { slugs: ['lead:view', 'lead:assign', 'lead:view:assigned-by-me'], allowed: ALL },
  docExec: { slugs: ['lead:view', 'doc:view'], allowed: ['OWN'] },
  docMgr: { slugs: ['lead:view', 'doc:view', 'doc:case:view-all'], allowed: ALL },
  procExec: { slugs: ['process:view', 'process:assignable'], allowed: ['OWN'] },
  viewer: { slugs: ['lead:view'], allowed: ALL }, // custom role, every scope
};
type Key = keyof typeof PRESETS;
const KEYS = Object.keys(PRESETS) as Key[];

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '10.6.6.6', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}
function rng(seed: number) { // mulberry32 — reproducible sequences
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function world() {
  const T = uid();
  tenants.push(T);
  await prisma.tenant.create({ data: { id: T, name: `prop-${T.slice(0, 8)}` } });
  const dS = (await prisma.department.create({ data: { tenantId: T, name: 'Sales' } })).id;
  const dD = (await prisma.department.create({ data: { tenantId: T, name: 'Documentation' } })).id;
  const R = {} as Record<Key | 'admin', string>;
  for (const k of KEYS) {
    const r = await prisma.role.create({ data: { tenantId: T, name: `${k}-${uid().slice(0, 4)}`, allowedScopes: PRESETS[k].allowed } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: PRESETS[k].slugs } } });
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    R[k] = r.id;
  }
  const ar = await prisma.role.create({ data: { tenantId: T, name: 'Admin' } });
  const ap = await prisma.permission.findMany({ where: { slug: { in: ['role:manage', 'role:view', 'user:view'] } } });
  await prisma.rolePermission.createMany({ data: ap.map(p => ({ roleId: ar.id, permissionId: p.id })) });
  R.admin = ar.id;
  const mkUser = async (departmentId: string | null, roles: Array<[string, ScopeType]> = []) => {
    const u = await prisma.user.create({ data: { tenantId: T, email: `p-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, departmentId } });
    for (const [roleId, scopeType] of roles) await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType } });
    const sessionId = uid();
    await prisma.session.create({ data: { id: sessionId, userId: u.id, tenantId: T, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId: T }, JWT_SECRET, { expiresIn: '1h' }) };
  };
  const admin = await mkUser(dS, [[R.admin, ScopeType.ORGANIZATION]]);
  const subject = await mkUser(dS, [[R.salesExec, ScopeType.OWN]]);
  const peerS = await mkUser(dS);
  const peerD = await mkUser(dD);
  // Leads: owned by the subject, by peers in each department, unowned, assigned-by-subject; each with an activity.
  const lead = async (ownerId: string | null, managerId: string | null = null) => {
    const l = await prisma.lead.create({ data: { tenantId: T, firstName: 'P', lastName: uid().slice(0, 6), ownerId, managerId } });
    await prisma.leadActivity.create({ data: { tenantId: T, leadId: l.id, type: LeadActivityType.OTHER, subject: 'x', state: 'PENDING', scheduledAt: new Date(Date.now() + 86_400_000) } });
    return l.id;
  };
  const L = [await lead(subject.id), await lead(peerS.id), await lead(peerD.id), await lead(null), await lead(peerS.id, subject.id), await lead(peerD.id, subject.id)];
  // Cases: subject owns the lead / process-assigned to subject / self-claimed while unowned / someone else's.
  const kase = async (leadId: string, o: { assignedTo?: string; processAssignedTo?: string } = {}) =>
    (await prisma.docCase.create({ data: { tenantId: T, leadId, createdBy: peerS.id, status: DocCaseStatus.ACTIVE, ...o } })).id;
  await kase(L[0]!); await kase(L[1]!, { processAssignedTo: subject.id }); await kase(L[3]!, { assignedTo: subject.id });
  await kase(L[2]!); await kase(L[4]!, { assignedTo: subject.id }); // self-claim on an OWNED lead: never counts
  return { T, R, admin, subject, dS, dD, mkUser };
}
type World = Awaited<ReturnType<typeof world>>;

/** The oracle: what `userId` may see right now, from current rows only. */
async function expected(w: World, userId: string) {
  const me = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const rows = await prisma.userRole.findMany({ where: { userId, role: { deletedAt: null } }, include: { role: { include: { permissions: { include: { permission: true } } } } } });
  const scopeOf = (slug: string): ScopeType | null => {
    let best: ScopeType | null = null;
    for (const r of rows) {
      if (!r.role.permissions.some(p => p.permission.slug === slug)) continue;
      const ceiling = r.role.allowedScopes.reduce((a, s) => (RANK[s] > RANK[a] ? s : a), 'OWN' as ScopeType);
      const eff = RANK[r.scopeType] > RANK[ceiling] ? ceiling : r.scopeType;
      if (!best || RANK[eff] > RANK[best]) best = eff;
    }
    return best;
  };
  const holds = (slug: string) => scopeOf(slug) !== null;
  const leads = await prisma.lead.findMany({ where: { tenantId: w.T, deletedAt: null } });
  const users = await prisma.user.findMany({ where: { tenantId: w.T, deletedAt: null } });
  const leadScope = scopeOf('lead:view');
  const visibleLead = (l: typeof leads[number]) => {
    switch (leadScope) {
      case 'ORGANIZATION': return true;
      case 'DEPARTMENT': return me.departmentId
        ? users.some(u => u.id === l.ownerId && u.departmentId === me.departmentId)
        : l.ownerId === userId;
      case 'TEAM': return l.ownerId === userId; // the subject belongs to no team
      case 'OWN': return l.ownerId === userId || (holds('lead:view:assigned-by-me') && l.managerId === userId);
      default: return false;
    }
  };
  const cases = await prisma.docCase.findMany({ where: { tenantId: w.T, deletedAt: null }, include: { lead: true } });
  const visibleCase = (c: typeof cases[number]) => holds('doc:case:view-all')
    || (c.assignedTo === userId && c.lead.ownerId === null)
    || (c.processAssignedTo === userId && holds('process:assignable'))
    || c.lead.ownerId === userId;
  return {
    leadView: leadScope !== null,
    docView: holds('doc:view'),
    leads: leads.filter(visibleLead).map(l => l.id).sort(),
    allLeads: leads.map(l => l.id),
    cases: holds('doc:view') ? cases.filter(visibleCase).map(c => c.id).sort() : [],
    allCases: cases.map(c => c.id),
  };
}

/** Every endpoint family, through the subject's ORIGINAL token, must equal the oracle. */
async function assertConverged(w: World, who: { id: string; token: string }, step: string) {
  const e = await expected(w, who.id);
  const list = await call('GET', '/leads?pageSize=200', who.token);
  if (!e.leadView) {
    expect([step, list.status]).toEqual([step, 403]);
  } else {
    expect([step, (list.body.data as any[]).map(l => l.id).sort()]).toEqual([step, e.leads]);
    expect([step, list.body.total]).toEqual([step, e.leads.length]);
    for (const id of e.allLeads) {
      expect([step, id, (await call('GET', `/leads/${id}`, who.token)).status]).toEqual([step, id, e.leads.includes(id) ? 200 : 404]);
    }
    const acts = await call('GET', '/lead-activities?pageSize=200', who.token);
    expect([step, [...new Set((acts.body.data as any[]).map(a => a.leadId))].sort()]).toEqual([step, e.leads]);
  }
  const q = await call('GET', '/documentation/cases?pageSize=100', who.token);
  if (!e.docView) {
    expect([step, q.status]).toEqual([step, 403]);
  } else {
    expect([step, (q.body.data as any[]).map(c => c.id).sort()]).toEqual([step, e.cases]);
    for (const id of e.allCases) {
      expect([step, id, (await call('GET', `/documentation/cases/${id}`, who.token)).status]).toEqual([step, id, e.cases.includes(id) ? 200 : 404]);
    }
  }
}

const currentSet = async (userId: string) =>
  (await prisma.userRole.findMany({ where: { userId }, select: { roleId: true, scopeType: true } }));

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);
afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const T of tenants) {
    await prisma.docCase.deleteMany({ where: { tenantId: T } });
    await prisma.leadActivity.deleteMany({ where: { tenantId: T } });
    await prisma.session.deleteMany({ where: { tenantId: T } });
    await prisma.lead.deleteMany({ where: { tenantId: T } });
    await prisma.userRole.deleteMany({ where: { user: { tenantId: T } } });
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId: T } } });
    await prisma.role.deleteMany({ where: { tenantId: T } });
    await prisma.user.deleteMany({ where: { tenantId: T } });
    await prisma.department.deleteMany({ where: { tenantId: T } });
    await prisma.tenant.deleteMany({ where: { id: T } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 120_000);

describe('property: random role-change sequences converge on the next request', () => {
  for (const seed of [11, 29, 47]) {
    it(`seed ${seed}: 24 random steps; after each, every endpoint family == policy(current roles, ownership)`, async () => {
      const w = await world();
      const s = w.subject;
      const rand = rng(seed);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
      const anyScope = () => pick(ALL);
      let lastTransition: unknown = null;
      await assertConverged(w, s, `seed${seed}:start`);
      for (let i = 0; i < 24; i++) {
        const op = pick(['add', 'remove', 'transition', 'transition', 'stale', 'retry', 'concurrent'] as const);
        const k = pick(KEYS);
        const step = `seed${seed}:${i}:${op}:${k}`;
        if (op === 'add') {
          const scope = anyScope();
          const r = await call('POST', `/roles/${w.R[k]}/users`, w.admin.token, { userId: s.id, scopeType: scope });
          expect([step, r.status]).toEqual([step, PRESETS[k].allowed.includes(scope) ? 201 : 400]);
        } else if (op === 'remove') {
          await call('DELETE', `/roles/${w.R[k]}/users/${s.id}`, w.admin.token);
        } else if (op === 'transition' || op === 'retry') {
          if (op === 'retry' && lastTransition) {
            const r = await call('PUT', `/users/${s.id}/roles`, w.admin.token, lastTransition);
            expect([step, r.status]).toEqual([step, (r.status === 409 ? 409 : 200)]); // applied → no-op 200; superseded → 409
          } else {
            const to = [...new Set([k, pick(KEYS)])].filter(() => true).slice(0, 1 + Math.floor(rand() * 2))
              .map(key => ({ roleId: w.R[key as Key], scopeType: pick(PRESETS[key as Key].allowed) }));
            const body = { from: await currentSet(s.id), to, ...(rand() < 0.4 ? { departmentId: pick([w.dS, w.dD, null]) } : {}) };
            const r = await call('PUT', `/users/${s.id}/roles`, w.admin.token, body);
            expect([step, r.status]).toEqual([step, 200]);
            lastTransition = body;
          }
        } else if (op === 'stale') {
          const r = await call('PUT', `/users/${s.id}/roles`, w.admin.token, { from: [{ roleId: w.R.viewer, scopeType: 'TEAM' }, { roleId: w.R.salesMgr, scopeType: 'TEAM' }], to: [{ roleId: w.R[k], scopeType: PRESETS[k].allowed[0] }] });
          expect([step, [200, 409].includes(r.status)]).toEqual([step, true]); // 200 only if it happened to match / no-op
        } else {
          const from = await currentSet(s.id);
          const a = { from, to: [{ roleId: w.R.docExec, scopeType: 'OWN' }] };
          const b = { from, to: [{ roleId: w.R.salesMgr, scopeType: 'DEPARTMENT' }] };
          const [ra, rb] = await Promise.all([call('PUT', `/users/${s.id}/roles`, w.admin.token, a), call('PUT', `/users/${s.id}/roles`, w.admin.token, b)]);
          const statuses = [ra.status, rb.status].sort();
          expect([step, statuses.includes(200), statuses.every(x => x === 200 || x === 409)]).toEqual([step, true, true]);
        }
        await assertConverged(w, s, step);
      }
    }, 240_000);
  }
});

describe('transition matrix: every preset pair', () => {
  it('replace A→B, keep A + add B, and a mis-scoped B are each exactly policy(current roles) on the open session', async () => {
    const w = await world();
    for (const a of KEYS) {
      for (const b of KEYS) {
        if (a === b) continue;
        const u = await w.mkUser(w.dS, [[w.R[a], PRESETS[a].allowed[0]!]]);
        const step = `${a}->${b}`;
        // replace
        const r = await call('PUT', `/users/${u.id}/roles`, w.admin.token, { from: [{ roleId: w.R[a], scopeType: PRESETS[a].allowed[0] }], to: [{ roleId: w.R[b], scopeType: PRESETS[b].allowed[0] }], departmentId: w.dD });
        expect([step, r.status]).toEqual([step, 200]);
        await assertConverged(w, u, `${step}:replace`);
        // keep the new one, add the old one back (intentional multi-role)
        expect([step, (await call('POST', `/roles/${w.R[a]}/users`, w.admin.token, { userId: u.id, scopeType: PRESETS[a].allowed[0] })).status]).toEqual([step, 201]);
        await assertConverged(w, u, `${step}:keep+add`);
        // a mis-scoped target is rejected atomically
        if (!PRESETS[b].allowed.includes('DEPARTMENT')) {
          const bad = await call('PUT', `/users/${u.id}/roles`, w.admin.token, { from: await currentSet(u.id), to: [{ roleId: w.R[b], scopeType: 'DEPARTMENT' }] });
          expect([step, bad.status]).toEqual([step, 400]);
          await assertConverged(w, u, `${step}:rejected`);
        }
      }
    }
  }, 600_000);
});

describe('invariants', () => {
  it('tenant isolation is never widened: an ORGANIZATION-scope role sees nothing of another tenant', async () => {
    const w = await world();
    const other = await world();
    const u = await w.mkUser(w.dS, [[w.R.viewer, ScopeType.ORGANIZATION], [w.R.docMgr, ScopeType.ORGANIZATION]]);
    const foreignLeads = (await prisma.lead.findMany({ where: { tenantId: other.T } })).map(l => l.id);
    const foreignCases = (await prisma.docCase.findMany({ where: { tenantId: other.T } })).map(c => c.id);
    const seenLeads = ((await call('GET', '/leads?pageSize=200', u.token)).body.data as any[]).map(l => l.id);
    const seenCases = ((await call('GET', '/documentation/cases?pageSize=100', u.token)).body.data as any[]).map(c => c.id);
    expect(seenLeads.filter(id => foreignLeads.includes(id))).toEqual([]);
    expect(seenCases.filter(id => foreignCases.includes(id))).toEqual([]);
    for (const id of foreignLeads) expect((await call('GET', `/leads/${id}`, u.token)).status).toBe(404);
    for (const id of foreignCases) expect((await call('GET', `/documentation/cases/${id}`, u.token)).status).toBe(404);
    // and a transition naming the other tenant's role or department is rejected
    expect((await call('PUT', `/users/${u.id}/roles`, w.admin.token, { from: await currentSet(u.id), to: [{ roleId: other.R.docMgr, scopeType: 'ORGANIZATION' }] })).status).toBe(400);
  }, 120_000);
});
