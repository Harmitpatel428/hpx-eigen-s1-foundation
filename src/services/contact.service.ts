import { PrismaClient, Prisma } from '@prisma/client';
import { AuditService } from './audit.service';
import { ValidationError, ResourceNotFoundError } from '../types/exceptions';
import { AuthenticatedRequest } from '../middleware/auth.middleware';
import { assertLeadInScope, leadOwnerFilter } from '../utils/lead-scope.helper';
import { leadInScope, orNotFound } from '../utils/atomic-scope';
import { isOrganizationAdmin, type OwnerFilter } from '../utils/scope.helper';

type Caller = AuthenticatedRequest['user'];

/**
 * Contacts the caller may address. A lead-linked contact (the main one mirrors the lead's PII) only
 * while its parent lead passes the caller's lead filter. Lead-less contacts are Organization Admin
 * only (tenant-level on the id routes, `leadlessOwner` (contact ownerId scope) on the list).
 * May return a top-level OR: compose it with AND, never spread it beside another OR.
 */
export async function contactScope(
  user: Caller, prisma: PrismaClient, leadlessOwner: OwnerFilter = {},
): Promise<Prisma.ContactWhereInput> {
  const viaLead = { lead: leadInScope(user.tenantId, await leadOwnerFilter(user, prisma)) };
  if (!(await isOrganizationAdmin(prisma, user.userId))) return viaLead;
  return { OR: [{ leadId: null, ...leadlessOwner }, viaLead] };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A supplied leadId (body or query) must be a uuid: 400, never a 500 from the uuid column. null/undefined pass. */
export function assertLeadIdFormat(leadId: unknown): void {
  if (leadId != null && (typeof leadId !== 'string' || !UUID_RE.test(leadId))) throw new ValidationError('leadId must be a valid id.');
}

export interface CreateContactInput {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  title?: string;
  company?: string;
  leadId?: string;
}

export interface UpdateContactInput {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  title?: string;
  company?: string;
  leadId?: string;
}

export class ContactService {
  private readonly audit: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
  }

  /** Create a new contact */
  async createContact(ctx: Caller, input: CreateContactInput) {
    if (!input.firstName?.trim() || !input.lastName?.trim()) {
      throw new ValidationError('firstName and lastName are required.');
    }
    assertLeadIdFormat(input.leadId);
    if (input.leadId == null && !(await isOrganizationAdmin(this.prisma, ctx.userId))) {
      throw new ValidationError('leadId is required.'); // lead-less contacts are Organization Admin only
    }
    if (input.leadId) await assertLeadInScope(ctx, this.prisma, input.leadId);

    const contact = await this.prisma.contact.create({
      data: {
        tenantId: ctx.tenantId,
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email ?? null,
        phone: input.phone ?? null,
        title: input.title ?? null,
        company: input.company ?? null,
        leadId: input.leadId ?? null
      }
    });

    await this.audit.log({
      tenantId: ctx.tenantId,
      eventType: 'CONTACT_CREATED',
      entityType: 'Contact',
      entityId: contact.id,
      actorUserId: ctx.userId,
      operation: 'CREATE',
      payload: { firstName: input.firstName, lastName: input.lastName, email: input.email }
    });

    return contact;
  }

  /** Get a single contact by ID */
  async getContactById(ctx: Caller, contactId: string) {
    const contact = await this.prisma.contact.findFirst({
      where: { tenantId: ctx.tenantId, deletedAt: { equals: null }, id: contactId, AND: [await contactScope(ctx, this.prisma)] }
    });
    if (!contact) throw new ResourceNotFoundError();
    return contact;
  }

  /** Update a contact */
  async updateContact(ctx: Caller, contactId: string, input: UpdateContactInput) {
    assertLeadIdFormat(input.leadId);
    if (input.leadId === null && !(await isOrganizationAdmin(this.prisma, ctx.userId))) {
      throw new ValidationError('leadId is required.'); // unlinking would make it lead-less (admin only)
    }
    if (input.leadId) await assertLeadInScope(ctx, this.prisma, input.leadId);

    // Scope folded into the write: out of scope / reassigned since → P2025 → 404.
    const contact = await orNotFound(this.prisma.contact.update({
      where: { id: contactId, tenantId: ctx.tenantId, deletedAt: null, AND: [await contactScope(ctx, this.prisma)] },
      data: {
        ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
        ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.company !== undefined ? { company: input.company } : {}),
        ...(input.leadId !== undefined ? { leadId: input.leadId } : {})
      }
    }));

    await this.audit.log({
      tenantId: ctx.tenantId,
      eventType: 'CONTACT_UPDATED',
      entityType: 'Contact',
      entityId: contactId,
      actorUserId: ctx.userId,
      operation: 'UPDATE',
      payload: { changes: input }
    });

    return contact;
  }

  /** Soft-delete a contact */
  async deleteContact(ctx: Caller, contactId: string) {
    await orNotFound(this.prisma.contact.update({
      where: { id: contactId, tenantId: ctx.tenantId, deletedAt: null, AND: [await contactScope(ctx, this.prisma)] },
      data: { deletedAt: new Date() }
    }));

    await this.audit.log({
      tenantId: ctx.tenantId,
      eventType: 'CONTACT_DELETED',
      entityType: 'Contact',
      entityId: contactId,
      actorUserId: ctx.userId,
      operation: 'DELETE',
      payload: {}
    });
  }
}
