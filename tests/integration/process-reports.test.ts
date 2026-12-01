/**
 * Phase 2b — ProcessReportsService.summary over real Postgres. Covers time-in-Process
 * (avg/median/sampleCount + window exclusion), blocked-requirement/-case counts, overdue
 * count, and view-all/self visibility scoping.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import * as crypto from 'crypto';
import * as bcryptjs from 'bcryptjs';
import { PrismaClient, UserStatus } from '@prisma/client';
import { ProcessReportsService } from '../../src/services/process-reports.service';

const prisma = new PrismaClient();
const svc = new ProcessReportsService(prisma);
const uid = () => crypto.randomUUID();
const NOW = Date.now();
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000);

let tenantId: string, assignee: string, stranger: string;

async function mkUser(t: string) {
  const id = uid();
  await prisma.user.create({ data: { id, tenantId: t, email: `pr-${uid()}@test.invalid`, password: await bcryptjs.hash('x', 4), status: UserStatus.ACTIVE } });
  return id;
}
async function mkCase(data: Record<string, unknown>) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'C' }, select: { id: true } });
  return prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: assignee, processAssignedTo: assignee, ...data } as any, select: { id: true } });
}

beforeAll(async () => {
  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: 'PR' } });
  assignee = await mkUser(tenantId);
  stranger = await mkUser(tenantId);

  // Two completed-in-window cases: 2-day and 4-day time-in-Process → avg 3, median 3.
  await mkCase({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED', processAcceptedAt: daysAgo(3), processCompletedAt: daysAgo(1) });
  await mkCase({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED', processAcceptedAt: daysAgo(6), processCompletedAt: daysAgo(2) });
  // Completed long ago — outside the default 30-day window → excluded.
  await mkCase({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED', processAcceptedAt: daysAgo(44), processCompletedAt: daysAgo(40) });
  // Open accepted case with 2 blocked requirements + 1 non-blocked → blockedRequirements 2, blockedCases 1.
  const blocked = await mkCase({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' });
  await prisma.docCaseDocument.createMany({ data: [
    { tenantId, caseId: blocked.id, name: 'A', processRequirementStatus: 'BLOCKED' },
    { tenantId, caseId: blocked.id, name: 'B', processRequirementStatus: 'BLOCKED' },
    { tenantId, caseId: blocked.id, name: 'C', processRequirementStatus: 'RECEIVED_BY_PROCESS' },
  ] });
  // Overdue open Process-owned case.
  await mkCase({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED', dueDate: daysAgo(1) });
}, 60_000);

afterAll(async () => {
  await prisma.docCaseDocument.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await prisma.$disconnect();
}, 30_000);

describe('ProcessReportsService.summary', () => {
  it('computes time-in-Process, blocked, and overdue from real fields', async () => {
    const r = await svc.summary({ tenantId, userId: assignee } as any);
    expect(r.timeInProcess).toEqual({ avgDays: 3, medianDays: 3, sampleCount: 2 }); // 44-day case excluded
    expect(r.completedInWindow).toBe(2);
    expect(r.blockedRequirements).toBe(2);
    expect(r.blockedCases).toBe(1);
    expect(r.overdueCases).toBe(1);
    expect(Array.isArray(r.stageCycleTime)).toBe(true);
  });

  it('self-scopes: a non-assignee restrict sees nothing', async () => {
    const r = await svc.summary({ tenantId, userId: stranger } as any, { restrictToUserId: stranger });
    expect(r.timeInProcess.sampleCount).toBe(0);
    expect(r.completedInWindow).toBe(0);
    expect(r.blockedRequirements).toBe(0);
    expect(r.blockedCases).toBe(0);
    expect(r.overdueCases).toBe(0);
  });
});
