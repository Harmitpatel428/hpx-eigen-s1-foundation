import { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, permissionMiddleware } from '../middleware/auth.middleware';
import { activityLog } from '../services/activity-log.service';

/** GET /api/v1/audit-logs: the firm's own log, read only. */
export function createAuditRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.get('/', authMiddleware, permissionMiddleware('audit:view'), async (req, res) => {
    res.json(await activityLog(prisma, (req as AuthenticatedRequest).user.tenantId, req.query));
  });
  return router;
}
