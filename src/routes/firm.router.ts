import { Request, Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, permissionMiddleware } from '../middleware/auth.middleware';
import { Actor, FirmService } from '../services/firm.service';

const actor = (req: Request): Actor => {
  const { tenantId, userId } = (req as AuthenticatedRequest).user;
  return { tenantId, userId, ip: req.ip, userAgent: req.headers['user-agent'] };
};

/** /api/v1/firm: the signed-in person's own firm. There is no ID in any route. */
export function createFirmRouter(prisma: PrismaClient): Router {
  const router = Router();
  const firms = new FirmService(prisma);
  const manage = permissionMiddleware('firm:manage');

  router.use(authMiddleware);
  router.get('/', async (req, res) => { res.json(await firms.get(actor(req).tenantId)); });
  router.patch('/', manage, async (req, res) => { res.json(await firms.update(actor(req), req.body)); });
  router.put('/logo', manage, async (req, res) => { res.json(await firms.setLogo(actor(req), req.body.image)); });
  router.delete('/logo', manage, async (req, res) => { res.json(await firms.removeLogo(actor(req))); });
  router.get('/case-prefix', manage, async (req, res) => { res.json(await firms.otherLetters(actor(req).tenantId)); });
  router.post('/case-prefix', manage, async (req, res) => { res.json(await firms.applyLetters(actor(req))); });
  return router;
}
