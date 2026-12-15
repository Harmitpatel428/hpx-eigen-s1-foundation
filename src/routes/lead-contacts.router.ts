import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { ValidationError, ResourceNotFoundError } from '../types/exceptions';
import { PhoneService } from '../services/phone.service';
import { buildOwnerFilter, type ScopeType } from '../utils/scope.helper';
import { leadReadableViaCase } from '../utils/doc-case-visibility.helper';
import { assertLeadInScope, leadOwnerFilter } from '../utils/lead-scope.helper';
import { leadInScope, orNotFound } from '../utils/atomic-scope';

/**
 * Build the Lead person-cache payload from a contact's fields, dropping `email`
 * when another (non-deleted) lead in the tenant already owns it. Lead has
 * @@unique([tenantId, email]) but contacts may share an email, so copying a
 * shared email onto the Lead row would throw P2002 and abort setMain/delete.
 * Name always copies; a null email always copies (NULLs never collide). Company
 * copies ONLY when the contact carries a non-empty trimmed value — a blank /
 * undefined / null contact company is omitted so the Lead keeps its existing
 * company instead of being wiped by a contact that simply has no company.
 * On email collision the lead keeps its current email — search still resolves
 * the lead via the contact semi-join (C4).
 */
async function buildLeadCacheData(
  db: any, leadId: string, tenantId: string,
  contact: { firstName: string; lastName: string; email: string | null; company: string | null },
): Promise<{ firstName: string; lastName: string; company?: string; email?: string | null }> {
  const data: { firstName: string; lastName: string; company?: string; email?: string | null } = {
    firstName: contact.firstName, lastName: contact.lastName,
  };
  const company = contact.company?.trim();
  if (company) data.company = company;
  if (contact.email == null) {
    data.email = null;
  } else {
    const clash = await db.lead.findFirst({
      where: { tenantId, email: contact.email, deletedAt: null, id: { not: leadId } },
      select: { id: true },
    });
    if (!clash) data.email = contact.email;
  }
  return data;
}

export function createLeadContactsRouter(prisma: PrismaClient): Router {
  const router = Router({ mergeParams: true });
  const phoneService = new PhoneService(prisma);

  // GET /api/v1/leads/:leadId/contacts
  router.get(
    '/',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, scope, teamId, departmentId } = (req as AuthenticatedRequest).user;
        const { leadId } = req.params;

        // Verify the user's scope grants access to this lead (or ?caseId= names a case it can see)
        const ownerFilter = await leadReadableViaCase((req as AuthenticatedRequest).user, prisma, leadId, req.query.caseId)
          ? {}
          : await buildOwnerFilter((scope ?? 'OWN') as ScopeType, userId, teamId ?? null, departmentId ?? null, prisma, true);
        const visible = await prisma.lead.findFirst({
          where: { id: leadId, tenantId, deletedAt: null, ...ownerFilter },
          select: { id: true },
        });
        if (!visible) {
          res.status(404).json({ error: { message: 'Lead not found.' } });
          return;
        }

        const contacts = await (prisma as any).contact.findMany({
          where: { leadId, tenantId, deletedAt: null },
          orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
        });

        res.json({ data: contacts });
      } catch (err) { next(err); }
    }
  );

  // POST /api/v1/leads/:leadId/contacts
  router.post(
    '/',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        const { leadId } = req.params;
        const { firstName, lastName, email, phone, title, role, isMain, company } = req.body as {
          firstName: string; lastName: string; email?: string; phone?: string;
          title?: string; role?: string; isMain?: boolean; company?: string;
        };

        if (!firstName || !lastName) throw new ValidationError('firstName and lastName are required.');
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.leadId);

        const lead = await (prisma as any).lead.findFirst({ where: { id: leadId, tenantId, deletedAt: null } });
        if (!lead) throw new ResourceNotFoundError();

        await (prisma as any).$transaction(async (tx: any) => {
          if (isMain) {
            await tx.contact.updateMany({ where: { leadId, tenantId, deletedAt: null }, data: { isMain: false } });
          }
          const contact = await tx.contact.create({
            data: { tenantId, leadId, firstName, lastName, email: email ?? null, phone: phone ?? null, title: title ?? null, role: role ?? null, company: company ?? null, isMain: isMain ?? false },
          });
          if (phone) {
            await phoneService.attach(tx, leadId, tenantId, phone, { isPrimary: isMain ?? false, source: 'MANUAL' });
            if (isMain) await phoneService.syncLeadPhone(tx, leadId);
          }
          // Add-as-main must reverse-sync person fields (name/company/email) onto the
          // Lead row — same shared helper as PUT setMain (B1). Without this, a contact
          // created directly as main never updates Lead.company/name.
          if (isMain) {
            const data = await buildLeadCacheData(tx, leadId, tenantId, contact);
            await tx.lead.update({ where: { id: leadId }, data });
          }
          return contact;
        });

        const contacts = await (prisma as any).contact.findMany({
          where: { leadId, tenantId, deletedAt: null },
          orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
        });

        res.status(201).json({ data: contacts });
      } catch (err) { next(err); }
    }
  );

  // PUT /api/v1/leads/:leadId/contacts/:contactId
  router.put(
    '/:contactId',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.leadId);
        const { leadId, contactId } = req.params;
        const { firstName, lastName, email, phone, title, role, isMain, company } = req.body as {
          firstName?: string; lastName?: string; email?: string; phone?: string;
          title?: string; role?: string; isMain?: boolean; company?: string;
        };

        const existing = await (prisma as any).contact.findFirst({ where: { id: contactId, leadId, tenantId, deletedAt: null } });
        if (!existing) throw new ResourceNotFoundError();

        // The contact write below carries the parent-lead scope in its own WHERE (atomic; no TOCTOU).
        const parentScope = leadInScope(tenantId, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));

        await (prisma as any).$transaction(async (tx: any) => {
          if (isMain === true) {
            await tx.contact.updateMany({ where: { leadId, tenantId, deletedAt: null, id: { not: contactId } }, data: { isMain: false } });
          }
          await orNotFound(tx.contact.update({
            where: { id: contactId, leadId, tenantId, deletedAt: null, lead: parentScope },
            data: {
              ...(firstName !== undefined ? { firstName } : {}),
              ...(lastName !== undefined ? { lastName } : {}),
              ...(email !== undefined ? { email } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(title !== undefined ? { title } : {}),
              ...(role !== undefined ? { role } : {}),
              ...(company !== undefined ? { company } : {}),
              ...(isMain !== undefined ? { isMain } : {}),
            },
          }));
          if (phone !== undefined && existing.phone !== phone) {
            if (existing.phone) await phoneService.deactivate(tx, leadId, existing.phone);
            if (phone) await phoneService.attach(tx, leadId, tenantId, phone, { isPrimary: isMain === true, source: 'MANUAL' });
          }
          // R4: setMain → contact's phone becomes lead primary
          if (isMain === true) {
            const effectivePhone = phone !== undefined ? phone : existing.phone;
            if (effectivePhone) {
              await phoneService.setPrimary(tx, leadId, effectivePhone);
              await phoneService.syncLeadPhone(tx, leadId);
            }
          }

          // B1: setMain → copy PERSON_FIELDS (minus phone) to Lead row
          if (isMain === true) {
            const newMain = await tx.contact.findFirst({
              where: { id: contactId },
              select: { firstName: true, lastName: true, email: true, company: true },
            });
            if (newMain) {
              const data = await buildLeadCacheData(tx, leadId, tenantId, newMain);
              await tx.lead.update({ where: { id: leadId }, data });
            }
          }

          // B3: Reverse sync — main contact edits propagate to lead fields (minus phone)
          const isMainAfterUpdate = isMain ?? existing.isMain;
          if (isMainAfterUpdate && isMain !== true) {
            const syncData: Record<string, string | null | undefined> = {};
            if (firstName !== undefined) syncData.firstName = firstName;
            if (lastName !== undefined) syncData.lastName = lastName;
            // Company syncs only when non-empty (trimmed); a blank edit preserves the
            // existing Lead.company rather than clearing it.
            if (company !== undefined && company.trim() !== '') syncData.company = company.trim();
            // email is unique per lead — only sync if it won't collide with another lead
            if (email !== undefined && email !== null) {
              const clash = await tx.lead.findFirst({ where: { tenantId, email, deletedAt: null, id: { not: leadId } }, select: { id: true } });
              if (!clash) syncData.email = email;
            } else if (email === null) {
              syncData.email = null;
            }
            if (Object.keys(syncData).length > 0) {
              await tx.lead.update({ where: { id: leadId }, data: syncData });
            }
          }
        });

        const contacts = await (prisma as any).contact.findMany({
          where: { leadId, tenantId, deletedAt: null },
          orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
        });

        res.json({ data: contacts });
      } catch (err) { next(err); }
    }
  );

  // DELETE /api/v1/leads/:leadId/contacts/:contactId
  router.delete(
    '/:contactId',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.leadId);
        const { leadId, contactId } = req.params;

        const existing = await (prisma as any).contact.findFirst({ where: { id: contactId, leadId, tenantId, deletedAt: null } });
        if (!existing) throw new ResourceNotFoundError();

        // Scope folded into the soft-delete's own WHERE: reassigned-out-of-scope since the pre-check -> 404.
        await orNotFound((prisma as any).contact.update({
          where: { id: contactId, leadId, tenantId, deletedAt: null, lead: leadInScope(tenantId, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma)) },
          data: { deletedAt: new Date() },
        }));

        // Deactivate phone in history (keeps record)
        if (existing.phone) {
          await phoneService.deactivate(prisma as any, leadId, existing.phone);
        }

        // B4: If deleted contact was main, auto-promote and resync lead cache
        if (existing.isMain) {
          const next = await (prisma as any).contact.findFirst({ where: { leadId, tenantId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
          if (next) {
            await (prisma as any).contact.update({ where: { id: next.id }, data: { isMain: true } });
            // Copy promoted contact's fields to Lead (minus phone; email guarded against unique clash)
            const data = await buildLeadCacheData(prisma, leadId, tenantId, next);
            await (prisma as any).lead.update({ where: { id: leadId }, data });
            if (next.phone) {
              await phoneService.setPrimary(prisma, leadId, next.phone);
              await phoneService.syncLeadPhone(prisma, leadId);
            }
          }
          // if next is null: leave Lead fields unchanged (no null-wipe)
        }

        const contacts = await (prisma as any).contact.findMany({
          where: { leadId, tenantId, deletedAt: null },
          orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
        });

        res.json({ data: contacts });
      } catch (err) { next(err); }
    }
  );

  return router;
}
