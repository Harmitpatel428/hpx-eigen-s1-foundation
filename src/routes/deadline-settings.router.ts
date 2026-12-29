import { Request, RequestHandler, Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { DeadlineSettingsService } from '../services/deadline-settings.service';
import { UserContext } from '../services/case-calendar.service';
import { ResourceNotFoundError } from '../types/exceptions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9a-f][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** /api/v1/settings/deadlines — administrators only. Every change is one save with its line in the activity log. */
export function createDeadlineSettingsRouter(prisma: PrismaClient): Router {
  const router = Router(), svc = new DeadlineSettingsService(prisma);
  router.use(authMiddleware, permissionMiddleware('role:manage'));

  const answer = (run: (ctx: UserContext, req: Request) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    try {
      const { tenantId, userId } = (req as AuthenticatedRequest).user, ua = req.headers['user-agent'];
      res.json({ success: true, data: await run({ tenantId, userId, actorIp: req.ip, actorUserAgent: Array.isArray(ua) ? ua[0] : ua }, req) });
    } catch (e) { next(e); }
  };
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const id = (req: Request) => { if (!UUID_RE.test(req.params.id!)) throw new ResourceNotFoundError(); return req.params.id!; };

  router.get('/', answer(ctx => svc.read(ctx)));
  router.post('/on', answer(async ctx => svc.switchOn(ctx)));
  router.put('/people', answer((ctx, req) => svc.people(ctx, body(req))));
  router.put('/office-days', answer((ctx, req) => svc.officeDays(ctx, body(req))));
  router.put('/safety-days', answer(async (ctx, req) => svc.safetyDays(ctx, body(req))));
  router.post('/holidays', answer((ctx, req) => svc.addHoliday(ctx, body(req))));
  router.delete('/holidays/:id', answer((ctx, req) => svc.removeHoliday(ctx, id(req))));
  router.post('/years/:year/confirm', answer(async (ctx, req) => svc.confirmYear(ctx, Number(req.params.year))));
  router.post('/leave', answer(async (ctx, req) => svc.addLeave(ctx, body(req))));
  router.post('/leave/:id/end', answer((ctx, req) => svc.endLeave(ctx, id(req))));
  return router;
}
