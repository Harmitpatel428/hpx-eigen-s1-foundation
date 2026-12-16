import { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedRequest } from './auth.middleware';
import { ResourceNotFoundError } from '../types/exceptions';
import { processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';

/**
 * Phase 1e — scope the shared Case Operations Engine timeline-read + stage-action routes to the
 * caller's Process visibility. A caller WITHOUT `process:case:view-all` may only touch a case
 * assigned to them (processAssignedTo = self); any other case reads as not-found (404). Holders of
 * `process:case:view-all` (Process Manager / Organization Admin) are unaffected. Mounted via
 * router.use AFTER authMiddleware + requireCaseEngineEnabled, so req.user and req.params.caseId
 * (mergeParams) are populated.
 *
 * ponytail: today the ONLY non-view-all caller of these routes is Process Executive — no
 * Documentation role holds case-stage:* / case-timeline:view. If a Doc role is ever granted those
 * perms, broaden this to the doc∪process union (docCaseVisibilityWhere) exempted by either view-all,
 * so Doc users aren't 404'd on their own cases.
 */
export function requireProcessCaseVisible(prisma: PrismaClient) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const { tenantId, userId, permissions } = (req as AuthenticatedRequest).user;
      if (permissions['process:case:view-all']) return next();
      const caseId = (req.params as { caseId?: string }).caseId;
      const visible = caseId
        ? await prisma.docCase.findFirst({ where: { id: caseId, tenantId, deletedAt: null, ...processCaseVisibilityWhere(userId) }, select: { id: true } })
        : null;
      if (!visible) throw new ResourceNotFoundError();
      next();
    } catch (err) { next(err); }
  };
}
