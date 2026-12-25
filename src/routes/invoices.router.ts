import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, InvoiceStatus } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { InvoiceService } from '../services/invoice.service';
import { ValidationError } from '../types/exceptions';
import { parentLeadScope } from '../utils/lead-scope.helper';
import { parsePiece } from '../utils/piece.helper';
import { parseUuid } from '../domain/billing';

export function createInvoicesRouter(prisma: PrismaClient): Router {
  const router = Router();
  const invoiceService = new InvoiceService(prisma);
  
  router.use(authMiddleware);

  // ─── GET /api/v1/invoices ───────────────────────────────────────────
  // ?limit=100&after=<next> is one piece of the list; ?owing=true is every invoice a payment can be recorded against.
  router.get('/', permissionMiddleware('invoice:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      if (!user || !user.tenantId) {
        res.status(401).json({ message: 'Tenant ID missing from token' });
        return;
      }
      const { userId, tenantId } = user;
      const piece = parsePiece(req.query);
      if (piece) {
        res.json(await invoiceService.pageInvoices({ tenantId, userId }, piece, await parentLeadScope(user, prisma)));
        return;
      }
      if (req.query.owing === 'true') {
        res.json({ data: await invoiceService.listOwing({ tenantId, userId }, await parentLeadScope(user, prisma)) });
        return;
      }
      const status = req.query.status as InvoiceStatus | undefined;
      const opportunityId = req.query.opportunityId ? parseUuid(req.query.opportunityId, 'opportunityId') : undefined;

      if (status && !Object.values(InvoiceStatus).includes(status)) {
        throw new ValidationError(`status must be one of: ${Object.values(InvoiceStatus).join(', ')}`);
      }

      const invoices = await invoiceService.listInvoices(
        { tenantId, userId },
        { status, opportunityId },
        await parentLeadScope(user, prisma)
      );

      res.json({ data: invoices, total: invoices.length });
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/v1/invoices/:id ───────────────────────────────────────
  router.get('/:id', permissionMiddleware('invoice:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      const invoice = await invoiceService.getInvoiceById({ tenantId, userId }, req.params.id, await parentLeadScope(user, prisma));
      res.json(invoice);
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/v1/invoices ──────────────────────────────────────────
  router.post('/', permissionMiddleware('invoice:create'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      if (!user || !user.tenantId) {
        res.status(401).json({ message: 'Tenant ID missing from token' });
        return;
      }
      const { userId, tenantId } = user;
      const invoice = await invoiceService.createInvoice(
        { tenantId, userId },
        req.body ?? {},
        await parentLeadScope(user, prisma)
      );

      res.status(201).json(invoice);
    } catch (err) {
      next(err);
    }
  });

  // ─── PATCH /api/v1/invoices/:id ─────────────────────────────────────
  router.patch('/:id', permissionMiddleware('invoice:edit'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      const invoice = await invoiceService.updateInvoice(
        { tenantId, userId },
        req.params.id,
        req.body ?? {},
        await parentLeadScope(user, prisma)
      );

      res.json(invoice);
    } catch (err) {
      next(err);
    }
  });

  // ─── DELETE /api/v1/invoices/:id ────────────────────────────────────
  router.delete('/:id', permissionMiddleware('invoice:delete'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const { userId, tenantId } = user;
      await invoiceService.deleteInvoice({ tenantId, userId }, req.params.id, await parentLeadScope(user, prisma));
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
