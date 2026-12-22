import { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedRequest } from './auth.middleware';
import { ResourceNotFoundError } from '../types/exceptions';
import { processCaseVisibilityWhere, handedToProcessWhere } from '../utils/process-case-visibility.helper';
import { docCaseVisibilityWhere } from '../utils/doc-case-visibility.helper';

/**
 * Scope the shared Case Operations Engine timeline + stage routes to cases the caller may open; any
 * other case reads as not-found (404). Mounted via router.use AFTER authMiddleware +
 * requireCaseEngineEnabled, so req.user and req.params.caseId (mergeParams) are populated.
 *  - Without `process:case:view-all`: only cases assigned to the caller in Process.
 *  - A case never handed to Process: only when the caller can open it in Documentation (`doc:view`,
 *    plus `doc:case:view-all` or docCaseVisibilityWhere). Process access alone never reaches it.
 * Organization Admin holds all three permissions and skips the lookup.
 *
 * ponytail: a Documentation role given case-stage:* / case-timeline:view still needs
 * `process:case:view-all` or a Process assignment here. No Documentation screen calls these routes;
 * if one does, exempt `doc:case:view-all` / docCaseVisibilityWhere from the first rule too.
 */
export function requireProcessCaseVisible(prisma: PrismaClient) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const { tenantId, userId, permissions } = (req as AuthenticatedRequest).user;
      const processViewAll = !!permissions['process:case:view-all'];
      const docView = !!permissions['doc:view'];
      const docViewAll = docView && !!permissions['doc:case:view-all'];
      if (processViewAll && docViewAll) return next();
      const handedOrInDocumentation = docViewAll ? {}
        : docView ? { OR: [handedToProcessWhere, docCaseVisibilityWhere(userId)] }
        : handedToProcessWhere;
      const caseId = (req.params as { caseId?: string }).caseId;
      const visible = caseId
        ? await prisma.docCase.findFirst({
            where: {
              id: caseId, tenantId, deletedAt: null,
              ...processCaseVisibilityWhere(processViewAll ? undefined : userId),
              AND: [handedOrInDocumentation],
            },
            select: { id: true },
          })
        : null;
      if (!visible) throw new ResourceNotFoundError();
      next();
    } catch (err) { next(err); }
  };
}
