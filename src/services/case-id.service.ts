import { PrismaClient, Prisma } from '@prisma/client';
import { newCaseCode, writeCaseNumber } from '../domain/caseNumber';
import { AuditService } from './audit.service';
import { ResourceNotFoundError, BusinessRuleViolationError } from '../types/exceptions';
import type { TenantContext } from './documentation.service';

/**
 * An ID nobody has: the letters the firm chose, then 8 random characters. Both columns are unique,
 * so the database has the last word; the look-up only spares someone an error once in a million years.
 */
export async function newCaseNumber(tx: Prisma.TransactionClient, tenantId: string): Promise<{ caseNumber: string; caseCode: string }> {
  const { casePrefix } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { casePrefix: true } });
  for (let i = 0; i < 5; i++) {
    const caseCode = newCaseCode();
    if (await tx.docCase.findUnique({ where: { caseCode }, select: { id: true } })) continue;
    return { caseNumber: writeCaseNumber(casePrefix ?? 'HPX', caseCode), caseCode };
  }
  throw new BusinessRuleViolationError('Could not allocate a case number. Please retry.');
}

export class CaseIdService {
  private readonly audit: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
  }

  /**
   * Idempotent — returns existing caseNumber if already set.
   * Must be called inside an existing interactive transaction.
   */
  async generateCaseIdInTx(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    docCaseId: string,
  ): Promise<{ caseNumber: string; alreadyGenerated: boolean }> {
    const docCase = await tx.docCase.findFirst({
      where: { id: docCaseId, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (!docCase) throw new ResourceNotFoundError();

    if (docCase.caseNumber) {
      return { caseNumber: docCase.caseNumber, alreadyGenerated: true };
    }

    const number = await newCaseNumber(tx, ctx.tenantId);
    const { caseNumber } = number;
    await tx.docCase.update({ where: { id: docCaseId }, data: number });

    await this.audit.appendInTx(tx, {
      tenantId: ctx.tenantId,
      eventType: 'CASE_ID_GENERATED',
      entityType: 'DocCase',
      entityId: docCaseId,
      actorUserId: ctx.userId,
      operation: 'CREATE',
      payload: { caseNumber, docCaseId, leadId: docCase.leadId },
    });

    return { caseNumber, alreadyGenerated: false };
  }

  /** Manual generation — wraps generateCaseIdInTx in its own transaction. */
  async generateCaseIdManual(
    ctx: TenantContext,
    caseId: string,
  ): Promise<{ caseId: string; caseNumber: string; alreadyGenerated: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const result = await this.generateCaseIdInTx(tx, ctx, caseId);
      return { caseId, caseNumber: result.caseNumber, alreadyGenerated: result.alreadyGenerated };
    }, { maxWait: 5000, timeout: 15000 });
  }
}
