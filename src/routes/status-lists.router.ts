import { Router, Request } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { requireCaseEngineEnabled } from '../middleware/case-engine.middleware';
import type { UserContext } from '../services/case-type.service';
import { StatusListsService } from '../services/status-lists.service';
import { ValidationError } from '../types/exceptions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: unknown) => { if (typeof v !== 'string' || !UUID_RE.test(v)) throw new ValidationError('Invalid id.'); return v.toLowerCase(); };
const ctxOf = (req: Request): UserContext => {
  const u = (req as AuthenticatedRequest).user;
  return { tenantId: u.tenantId, userId: u.userId, actorIp: req.ip, actorUserAgent: req.get('user-agent') };
};

/** Mounted at /api/v1/component-statuses: the firm's status lists. Every write answers with the whole setup, as GET does. */
export function createStatusListsRouter(prisma: PrismaClient): Router {
  const router = Router(), service = new StatusListsService(prisma);
  router.use(authMiddleware, requireCaseEngineEnabled(prisma));

  type Run = (ctx: UserContext, req: Request, body: Record<string, unknown>) => Promise<unknown>;
  const add = (method: 'get' | 'post' | 'patch' | 'put', path: string, run: Run) =>
    router[method](path, permissionMiddleware(method === 'get' ? 'case-type:view' : 'case-type:manage'), async (req: Request, res, next) => {
      try { res.json({ success: true, data: await run(ctxOf(req), req, (req.body ?? {}) as Record<string, unknown>) }); } catch (e) { next(e); }
    });

  const autoNext = (body: Record<string, unknown>) => (body.autoNextId != null ? { ...body, autoNextId: uuid(body.autoNextId) } : body);
  add('get', '/', ctx => service.setup(ctx));
  add('post', '/lists', (ctx, _req, body) => service.createList(ctx, body));
  add('patch', '/lists/:listId', (ctx, req, body) => service.updateList(ctx, uuid(req.params.listId), body));
  add('put', '/lists/:listId/order', (ctx, req, body) => {
    if (!Array.isArray(body.ids) || body.ids.length > 500) throw new ValidationError('ids must be a list.');
    return service.order(ctx, uuid(req.params.listId), body.ids.map(uuid));
  });
  add('post', '/lists/:listId/statuses', (ctx, req, body) => service.saveStatus(ctx, uuid(req.params.listId), null, autoNext(body)));
  add('patch', '/lists/:listId/statuses/:statusId', (ctx, req, body) => service.saveStatus(ctx, uuid(req.params.listId), uuid(req.params.statusId), autoNext(body)));
  add('put', '/components/:componentId/list', (ctx, req, body) => {
    if (body.listId === undefined) throw new ValidationError('listId is needed; null is the default list.');
    return service.useList(ctx, uuid(req.params.componentId), body.listId === null ? null : uuid(body.listId));
  });
  return router;
}
