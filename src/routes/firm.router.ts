import { Request, Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, permissionMiddleware } from '../middleware/auth.middleware';
import { FirmExportService } from '../services/firm-export.service';
import { Actor, FirmService } from '../services/firm.service';

const actor = (req: Request): Actor => {
  const { tenantId, userId } = (req as AuthenticatedRequest).user;
  return { tenantId, userId, ip: req.ip, userAgent: req.headers['user-agent'] };
};

/** /api/v1/firm: the signed-in person's own firm. There is no ID in any route. */
export function createFirmRouter(prisma: PrismaClient): Router {
  const router = Router();
  const firms = new FirmService(prisma);
  const exports = new FirmExportService(prisma);
  const manage = permissionMiddleware('firm:manage'), mayExport = permissionMiddleware('firm:export');

  router.use(authMiddleware);
  router.get('/', async (req, res) => { res.json(await firms.get(actor(req).tenantId)); });
  router.patch('/', manage, async (req, res) => { res.json(await firms.update(actor(req), req.body)); });
  router.put('/logo', manage, async (req, res) => { res.json(await firms.setLogo(actor(req), req.body.image)); });
  router.delete('/logo', manage, async (req, res) => { res.json(await firms.removeLogo(actor(req))); });
  router.get('/case-prefix', manage, async (req, res) => { res.json(await firms.otherLetters(actor(req).tenantId)); });
  router.post('/case-prefix', manage, async (req, res) => { res.json(await firms.applyLetters(actor(req))); });
  router.get('/export', mayExport, async (req, res) => { res.json(await exports.counts(actor(req).tenantId)); });
  router.get('/export/:list', mayExport, async (req, res) => {
    const csv = await exports.csv(actor(req), String(req.params.list));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${req.params.list}.csv"`, 'Cache-Control': 'private, no-store' }).send(csv);
  });
  return router;
}
