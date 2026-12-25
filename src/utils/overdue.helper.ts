import type { PrismaClient } from '@prisma/client';

/** Overdue dates grouped by case, with the client each case belongs to. */
export async function withClient(prisma: PrismaClient, tenantId: string, rows: { caseId: string; _min: { scheduledAt: Date | null } }[]) {
  const cases = rows.length ? await prisma.docCase.findMany({ where: { tenantId, id: { in: rows.map(r => r.caseId) } }, select: { id: true, leadId: true } }) : [];
  const leadOf = new Map(cases.map(c => [c.id, c.leadId]));
  return rows.map(r => ({ caseId: r.caseId, leadId: leadOf.get(r.caseId)!, since: r._min.scheduledAt! }));
}
