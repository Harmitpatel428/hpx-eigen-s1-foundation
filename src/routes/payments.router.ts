import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, PaymentMethod } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { PaymentService } from '../services/payment.service';
import { ValidationError } from '../types/exceptions';
import { parentLeadScope } from '../utils/lead-scope.helper';
import { parsePiece } from '../utils/piece.helper';
import { parseUuid } from '../domain/billing';

export function createPaymentsRouter(prisma: PrismaClient): Router {
  const router = Router();
  const paymentService = new PaymentService(prisma);
  
  router.use(authMiddleware);

  // ─── GET /api/v1/payments ───────────────────────────────────────────
  // ?limit=100&after=<next> is one piece of the list.
  router.get('/', permissionMiddleware('payment:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      if (!user || !user.tenantId) {
        res.status(401).json({ message: 'Tenant ID missing from token' });
        return;
      }
      const { userId, tenantId } = user;
      const piece = parsePiece(req.query);
      if (piece) {
        res.json(await paymentService.pagePayments({ tenantId, userId }, piece, await parentLeadScope(user, prisma)));
        return;
      }
      const method = req.query.method as PaymentMethod | undefined;
      const invoiceId = req.query.invoiceId ? parseUuid(req.query.invoiceId, 'invoiceId') : undefined;

      if (method && !Object.values(PaymentMethod).includes(method)) {
        throw new ValidationError(`method must be one of: ${Object.values(PaymentMethod).join(', ')}`);
      }

      const payments = await paymentService.listPayments(
        { tenantId, userId },
        { method, invoiceId },
        await parentLeadScope(user, prisma)
      );

      res.json({ data: payments, total: payments.length });
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/v1/payments/:id ───────────────────────────────────────
  router.get('/:id', permissionMiddleware('payment:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      const payment = await paymentService.getPaymentById({ tenantId, userId }, req.params.id, await parentLeadScope(user, prisma));
      res.json(payment);
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/v1/payments ──────────────────────────────────────────
  router.post('/', permissionMiddleware('payment:create'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      if (!user || !user.tenantId) {
        res.status(401).json({ message: 'Tenant ID missing from token' });
        return;
      }
      const { userId, tenantId } = user;
      const payment = await paymentService.createPayment(
        { tenantId, userId },
        req.body ?? {},
        await parentLeadScope(user, prisma)
      );

      res.status(201).json(payment);
    } catch (err) {
      next(err);
    }
  });

  // ─── PATCH /api/v1/payments/:id ─────────────────────────────────────
  router.patch('/:id', permissionMiddleware('payment:edit'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      const payment = await paymentService.updatePayment(
        { tenantId, userId },
        req.params.id,
        req.body ?? {},
        await parentLeadScope(user, prisma)
      );

      res.json(payment);
    } catch (err) {
      next(err);
    }
  });

  // ─── DELETE /api/v1/payments/:id ────────────────────────────────────
  router.delete('/:id', permissionMiddleware('payment:delete'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      await paymentService.deletePayment({ tenantId, userId }, req.params.id, await parentLeadScope(user, prisma));
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
