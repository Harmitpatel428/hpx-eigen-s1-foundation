import type { Request, Response, NextFunction } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AuthenticatedRequest } from './auth.middleware';
import { ResourceNotFoundError } from '../types/exceptions';
import { lineAccess } from '../services/client-line.service';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { handedToProcessWhere, processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';

/** The files a person can open in at least one of their departments: Sales, Documentation or Process. */
export async function filesInReach(user: AuthenticatedRequest['user'], prisma: PrismaClient): Promise<Prisma.DocCaseWhereInput> {
  const { sees, docUser, processUser, leadScope } = lineAccess(user);
  const own = sees.Sales ? await leadOwnerFilter({ ...user, scope: leadScope.scope }, prisma) : null;
  const ways: Prisma.DocCaseWhereInput[] = [
    ...(sees.Documentation ? [docCaseVisibilityWhere(docUser)] : []),
    ...(sees.Process ? [{ AND: [processCaseVisibilityWhere(processUser), handedToProcessWhere] }] : []),
    ...(own ? [Object.keys(own).length ? { lead: own } : {}] : []),
  ];
  // An empty way means "every file", but Prisma would drop it out of an OR and leave only the others.
  return ways.some((way) => !Object.keys(way).length) ? {} : { OR: ways };
}

/**
 * For every address that acts on one file: a file the caller cannot open anywhere is a 404, whatever permission they
 * hold. Goes after permissionMiddleware. Not for accepting or refusing a new hand-off: that inbox is for the whole team.
 */
export const requireFileInReach = (prisma: PrismaClient, which: (params: Record<string, string>) => Prisma.DocCaseWhereInput = (p) => ({ id: p.caseId })) =>
  async (req: Request, _res: Response, next: NextFunction) => {
    const { user } = req as AuthenticatedRequest;
    const found = await prisma.docCase.findFirst({ where: { tenantId: user.tenantId, AND: [which(req.params as Record<string, string>), await filesInReach(user, prisma)] }, select: { id: true } });
    next(found ? undefined : new ResourceNotFoundError());
  };
