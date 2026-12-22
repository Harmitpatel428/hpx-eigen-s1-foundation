/**
 * Phase 2c — ProcessActivitiesService.listGlobal (department-wide feed). Real Postgres.
 * Covers view-all vs self scoping, the MINE narrowing, the OVERDUE filter, and the hard
 * isolation guarantee: DocActivity rows never leak onto the Process feed.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import * as crypto from 'crypto';
import * as bcryptjs from 'bcryptjs';
import { PrismaClient, UserStatus } from '@prisma/client';
import { ProcessActivitiesService } from '../../src/services/process-activities.service';
import { DocActivitiesService } from '../../src/services/doc-activities.service';
import { dayBounds } from '../../src/utils/follow-up.helper';

const prisma = new PrismaClient();
const svc = new ProcessActivitiesService(prisma);
const uid = () => crypto.randomUUID();
const ago = (d: number) => new Date(Date.now() - d * 86_400_000);
const ahead = (d: number) => new Date(Date.now() + d * 86_400_000);

let tenantId: string, exec: string, other: string, caseA: string, caseB: string;

let assigneeRoleId: string;
async function mkUser(t: string) {
  const id = uid();
  await prisma.user.create({ data: { id, tenantId: t, email: `pa-${uid()}@test.invalid`, password: await bcryptjs.hash('x', 4), status: UserStatus.ACTIVE } });
  // A Process assignee holds the assignee-pool marker (as the Process Executive preset does).
  await prisma.userRole.create({ data: { userId: id, roleId: assigneeRoleId } });
  return id;
}
async function mkCase(assignee: string) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'C', company: 'Co' }, select: { id: true } });
  const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: assignee, processAssignedTo: assignee, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' }, select: { id: true } });
  return c.id;
}

beforeAll(async () => {
  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: 'PA' } });
  assigneeRoleId = (await prisma.role.create({ data: { tenantId, name: `Process Executive ${uid().slice(0, 6)}` } })).id;
  const marker = await prisma.permission.findFirstOrThrow({ where: { slug: 'process:assignable' } });
  await prisma.rolePermission.create({ data: { roleId: assigneeRoleId, permissionId: marker.id } });
  exec = await mkUser(tenantId);
  other = await mkUser(tenantId);
  caseA = await mkCase(exec);   // assigned to exec
  caseB = await mkCase(other);  // assigned to someone else

  await prisma.processActivity.createMany({ data: [
    { tenantId, caseId: caseA, actorUserId: exec, type: 'FOLLOW_UP', subject: 'A-overdue', state: 'PENDING', scheduledAt: ago(2) },
    { tenantId, caseId: caseA, actorUserId: exec, type: 'NOTE', subject: 'A-log', state: 'COMPLETED', completedAt: ago(1) },
    { tenantId, caseId: caseB, actorUserId: other, type: 'FOLLOW_UP', subject: 'B-upcoming', state: 'PENDING', scheduledAt: ahead(2) },
  ] });
  // Isolation tripwire: a DocActivity on the same case must NEVER appear on the Process feed.
  await prisma.docActivity.create({ data: { tenantId, caseId: caseA, actorUserId: exec, type: 'FOLLOW_UP', subject: 'DOC-should-not-leak', state: 'PENDING', scheduledAt: ago(2) } });
}, 60_000);

afterAll(async () => {
  await prisma.processActivity.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docActivity.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await prisma.$disconnect();
}, 30_000);

const subjects = (data: { subject: string }[]) => data.map((d) => d.subject).sort();

describe('ProcessActivitiesService.listGlobal', () => {
  it('view-all sees every tenant case activity and never a DocActivity', async () => {
    const r = await svc.listGlobal({ tenantId, userId: exec }, undefined, 'ALL');
    expect(r.total).toBe(3);
    expect(subjects(r.data)).toEqual(['A-log', 'A-overdue', 'B-upcoming']);
    expect(r.data.some((d) => d.subject === 'DOC-should-not-leak')).toBe(false);
  });

  it('self-scope returns only the caller\'s assigned-case activities', async () => {
    const r = await svc.listGlobal({ tenantId, userId: exec }, exec, 'ALL');
    expect(subjects(r.data)).toEqual(['A-log', 'A-overdue']); // caseB (other's) excluded
  });

  it('MINE narrows to the caller\'s own assigned cases, pending only', async () => {
    const r = await svc.listGlobal({ tenantId, userId: exec }, undefined, 'MINE');
    expect(subjects(r.data)).toEqual(['A-overdue']); // A-log is COMPLETED; B is not exec's
  });

  it('OVERDUE filter returns only past-due pending activities', async () => {
    const r = await svc.listGlobal({ tenantId, userId: exec }, undefined, 'OVERDUE');
    expect(subjects(r.data)).toEqual(['A-overdue']);
  });
});

describe('completing and dating activities', () => {
  const docs = new DocActivitiesService(prisma);
  const ctx = () => ({ tenantId, userId: exec });
  const feeds = {
    Process: {
      add: (subject: string, scheduledAt: Date) => prisma.processActivity.create({ data: { tenantId, caseId: caseA, actorUserId: exec, type: 'FOLLOW_UP', subject, state: 'PENDING', scheduledAt } }),
      list: async (f: 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING') => (await svc.listGlobal(ctx(), undefined, f)).data,
      complete: (id: string, next: string) => svc.complete(ctx(), id, undefined, { nextFollowUp: next }),
      pendingAt: (at: Date) => prisma.processActivity.count({ where: { caseId: caseA, state: 'PENDING', scheduledAt: at } }),
    },
    Documentation: {
      add: (subject: string, scheduledAt: Date) => prisma.docActivity.create({ data: { tenantId, caseId: caseA, actorUserId: exec, type: 'FOLLOW_UP', subject, state: 'PENDING', scheduledAt } }),
      complete: (id: string, next: string) => docs.complete(ctx(), undefined, id, { nextFollowUp: next }),
      pendingAt: (at: Date) => prisma.docActivity.count({ where: { caseId: caseA, state: 'PENDING', scheduledAt: at } }),
    },
  };

  it.each(['Process', 'Documentation'] as const)('%s: completing twice (or four times at once) creates one follow-up', async (feed) => {
    const f = feeds[feed];
    const next = ahead(feed === 'Process' ? 40 : 41);
    const a = await f.add('twice', ahead(3));
    const r = await Promise.allSettled([1, 2, 3, 4].map(() => f.complete(a.id, next.toISOString())));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    await expect(f.complete(a.id, next.toISOString())).rejects.toMatchObject({ httpStatus: 400 });
    expect(await f.pendingAt(next)).toBe(1);
  });

  it('Process: "today" is the Indian calendar day, as in Sales', async () => {
    const f = feeds.Process;
    const { todayStart, tomorrowStart } = dayBounds();
    await f.add('last moment of yesterday', new Date(todayStart.getTime() - 1));
    await f.add('first moment of today', todayStart);
    await f.add('last moment of today', new Date(tomorrowStart.getTime() - 1));
    await f.add('first moment of tomorrow', tomorrowStart);
    const moments = async (b: 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING') => subjects(await f.list(b)).filter((x) => x.includes('moment'));
    expect(await moments('OVERDUE')).toEqual(['last moment of yesterday']);
    expect(await moments('DUE_TODAY')).toEqual(['first moment of today', 'last moment of today']);
    expect(await moments('UPCOMING')).toEqual(['first moment of tomorrow']);
  });
});
