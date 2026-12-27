/**
 * GET /documentation/activities/counts and GET /process/activities/counts: the figures in the two department headers.
 * Each one must equal the total of the list it stands for, for the same person, and never reach past that person's
 * own cases, department or firm. Real routers, sign-in and permission checks, and PostgreSQL.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';
import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { createProcessRouter } from '../../src/routes/process.router';
import { AppException } from '../../src/types/exceptions';
import { dayBounds } from '../../src/utils/follow-up.helper';

const prisma = new PrismaClient();
const uid = () => crypto.randomUUID();
const tenants: string[] = [];
let server: http.Server, base: string;
type Staff = { id: string; token: string };
type Firm = { id: string; docAll: Staff; docOwn: Staff; procAll: Staff; procOwn: Staff; own: string };
let a: Firm, b: Firm;

async function staff(tenantId: string, slugs: string[]): Promise<Staff> {
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  if (perms.length !== slugs.length) throw new Error('permissions not seeded');
  const role = await prisma.role.create({ data: { tenantId, name: `R-${uid()}`, permissions: { create: perms.map(p => ({ permissionId: p.id })) } } });
  const id = uid(), sessionId = uid();
  await prisma.user.create({ data: { id, tenantId, email: `dac-${id}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  await prisma.userRole.create({ data: { userId: id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  await prisma.session.create({ data: { id: sessionId, userId: id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: uid() } });
  return { id, token: jwt.sign({ sessionId, userId: id, tenantId }, process.env.JWT_SECRET ?? 'test-jwt-secret', { expiresIn: '1h' }) };
}

/** A case of `who` in both departments, with one open activity in each at every given time. */
async function work(tenantId: string, doc: Staff, proc: Staff, at: Date[]) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'C', lastName: uid(), ownerId: doc.id } });
  const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: doc.id, processAssignedTo: proc.id, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' } });
  const row = (scheduledAt: Date) => ({ tenantId, caseId: c.id, type: 'FOLLOW_UP' as const, subject: 's', state: 'PENDING' as const, scheduledAt });
  await prisma.docActivity.createMany({ data: at.map(t => ({ ...row(t), actorUserId: doc.id })) });
  await prisma.processActivity.createMany({ data: at.map(t => ({ ...row(t), actorUserId: proc.id })) });
  return { leadId: lead.id, caseId: c.id };
}

async function firm(own: Date[], others: Date[]): Promise<Firm> {
  const id = uid();
  tenants.push(id);
  await prisma.tenant.create({ data: { id, name: `dac-${id.slice(0, 8)}` } });
  const [docAll, docOwn, procAll, procOwn] = [
    await staff(id, ['doc:view', 'doc:case:view-all']), await staff(id, ['doc:view']),
    await staff(id, ['process:view', 'process:case:view-all', 'process:assignable']), await staff(id, ['process:view', 'process:assignable']),
  ];
  const mine = await work(id, docOwn, procOwn, own);
  await work(id, docAll, procAll, others);
  return { id, docAll, docOwn, procAll, procOwn, own: mine.caseId };
}

const late = () => new Date(dayBounds().todayStart.getTime() - 1);  // one moment before midnight in India
const today = () => dayBounds().todayStart;                         // midnight itself
const lastToday = () => new Date(dayBounds().tomorrowStart.getTime() - 1);
const next = () => dayBounds().tomorrowStart;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/documentation', createDocumentationRouter(prisma));
  app.use('/process', createProcessRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err instanceof AppException ? err.httpStatus : 500).json({ message: String((err as Error)?.message ?? err) });
  });
  server = http.createServer(app);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  a = await firm([late(), lastToday()], [late(), late(), today(), next()]);
  b = await firm([late(), late(), late()], [late(), late()]);
  // Never counted: work that is done, removed, or of a client in the Recycle Bin.
  const gone = await work(a.id, a.docOwn, a.procOwn, [late(), today(), next()]);
  await prisma.lead.update({ where: { id: gone.leadId }, data: { deletedAt: new Date() } });
  for (const extra of [{ state: 'COMPLETED' as const }, { state: 'PENDING' as const, deletedAt: new Date() }]) {
    const data = { tenantId: a.id, caseId: a.own, type: 'FOLLOW_UP' as const, subject: 's', scheduledAt: late(), ...extra };
    await prisma.docActivity.create({ data: { ...data, actorUserId: a.docOwn.id } });
    await prisma.processActivity.create({ data: { ...data, actorUserId: a.procOwn.id } });
  }
}, 60_000);

afterAll(async () => {
  await new Promise<void>(done => server.close(() => done()));
  const where = { tenantId: { in: tenants } };
  await prisma.docActivity.deleteMany({ where });
  await prisma.processActivity.deleteMany({ where });
  await prisma.docCase.deleteMany({ where });
  await prisma.lead.deleteMany({ where });
  await prisma.session.deleteMany({ where });
  await prisma.userRole.deleteMany({ where: { user: where } });
  await prisma.rolePermission.deleteMany({ where: { role: where } });
  await prisma.role.deleteMany({ where });
  await prisma.user.deleteMany({ where });
  await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
  await prisma.$disconnect();
}, 60_000);

const ask = async (path: string, token: string) => {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() as any };
};
type Dept = 'documentation' | 'process';
const counts = async (dept: Dept, who: Staff, q = '') => {
  const r = await ask(`/${dept}/activities/counts${q}`, who.token);
  expect(r.status).toBe(200);
  return r.body.data;
};
/** The figures, after proving each equals its own list. */
async function sameAsLists(dept: Dept, who: Staff) {
  const list = async (filter: string) => {
    const { body } = await ask(`/${dept}/activities?filter=${filter}&pageSize=200`, who.token);
    return (dept === 'process' ? body.data : body) as { total: number; data: { scheduledAt: string }[] };
  };
  const [c, overdue, due, upcoming, mine] = [await counts(dept, who), await list('OVERDUE'), await list('DUE_TODAY'), await list('UPCOMING'), await list('MINE')];
  expect(c).toEqual({
    overdue: overdue.total, dueToday: due.total, upcoming: upcoming.total > 0,
    ...(dept === 'process' ? { mine: mine.total, mineOverdue: mine.data.some(r => new Date(r.scheduledAt) < dayBounds().todayStart) } : {}),
  });
  return c;
}

describe('the figures equal their lists', () => {
  it('Documentation: for staff who see every case, and for staff who see their own', async () => {
    expect(await sameAsLists('documentation', a.docAll)).toEqual({ overdue: 3, dueToday: 2, upcoming: true });
    expect(await sameAsLists('documentation', a.docOwn)).toEqual({ overdue: 1, dueToday: 1, upcoming: false });
  });
  it('Process: the same, with the caller\'s own list', async () => {
    expect(await sameAsLists('process', a.procAll)).toEqual({ overdue: 3, dueToday: 2, upcoming: true, mine: 4, mineOverdue: true });
    expect(await sameAsLists('process', a.procOwn)).toEqual({ overdue: 1, dueToday: 1, upcoming: false, mine: 2, mineOverdue: true });
  });
});

describe('a client in the Recycle Bin', () => {
  it('is in no list of either department', async () => {
    for (const [dept, who] of [['documentation', a.docAll], ['process', a.procAll]] as const) {
      const { body } = await ask(`/${dept}/activities?filter=ALL&pageSize=200`, who.token);
      expect((dept === 'process' ? body.data : body).total).toBe(7); // six open and one done
    }
  });
});

describe('nobody gets past their own', () => {
  it('another firm\'s address or person changes nothing, and each firm sees its own', async () => {
    for (const [dept, mine, theirs] of [['documentation', a.docAll, b.docAll], ['process', a.procAll, b.procAll]] as const) {
      expect(await counts(dept, mine, `?tenantId=${b.id}&userId=${theirs.id}&ownerId=${theirs.id}`)).toEqual(await counts(dept, mine));
      expect((await counts(dept, theirs)).overdue).toBe(5);
    }
  });
  it('a colleague asked for by name stays hidden', async () => {
    expect((await counts('documentation', a.docOwn, `?userId=${a.docAll.id}`)).overdue).toBe(1);
    expect((await counts('process', a.procOwn, `?userId=${a.procAll.id}`)).overdue).toBe(1);
  });
  it('is refused without a sign-in, and to the other department', async () => {
    for (const dept of ['documentation', 'process']) expect((await ask(`/${dept}/activities/counts`, 'nonsense')).status).toBe(401);
    expect((await ask('/documentation/activities/counts', a.procAll.token)).status).toBe(403);
    expect((await ask('/process/activities/counts', a.docAll.token)).status).toBe(403);
  });
});
