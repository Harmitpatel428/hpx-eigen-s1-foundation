import { PrismaClient, InvoiceStatus, Prisma } from '@prisma/client';
import { AuditService } from './audit.service';
import { DuplicateResourceError, ResourceNotFoundError, ValidationError } from '../types/exceptions';
import { orNotFound } from '../utils/atomic-scope';
import { cutPiece, NEWEST_FIRST, Piece, pieceOf } from '../utils/piece.helper';
import {
  parseBillingName, parseDay, parseMoney, parsePercent, parseText, parseUuid,
  sameAsStored, SAVED_DIFFERENTLY, settle, statusWords, today, totals, usableName, utcDay,
} from '../domain/billing';

export interface UserContext {
  tenantId: string;
  userId: string;
}

/** Request body: nothing in it is trusted until parsed. */
export type InvoiceInput = Record<string, unknown>;

export const BILLING_TX = { maxWait: 5000, timeout: 15000 };

/** Lock order everywhere: tenant billing lock, then invoice row, then the audit lock (appendInTx). */
const lockBilling = (tx: Prisma.TransactionClient, tenantId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), 7002)`;

export const lockInvoice = (tx: Prisma.TransactionClient, tenantId: string, id: string) =>
  tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id}::uuid AND "tenantId" = ${tenantId}::uuid FOR UPDATE`;

const INCLUDE = {
  opportunity: { include: { lead: true, contact: true } },
  payments: { where: { deletedAt: { equals: null } } },
} satisfies Prisma.InvoiceInclude;

type InvoiceRow = Prisma.InvoiceGetPayload<{ include: typeof INCLUDE }>;

/** What the list and the PDF print of the client, and the payments the money is worked out from. */
const PRINTED = { select: { firstName: true, lastName: true, company: true } };
const PIECE_INCLUDE = {
  opportunity: { select: { title: true, lead: PRINTED, contact: PRINTED } },
  payments: { where: { deletedAt: { equals: null } }, select: { amount: true, status: true } },
} satisfies Prisma.InvoiceInclude;

/** The name both screens print: the stored one, else (rows older than the column) the client's company. */
export const shownBillingName = (invoice: {
  billingName: string | null;
  opportunity: { lead: { company: string | null } };
}) => invoice.billingName ?? usableName(invoice.opportunity.lead.company) ?? null;

/** The invoice plus its worked-out status and money. */
function withMoney<T extends InvoiceRow | Prisma.InvoiceGetPayload<{ include: typeof PIECE_INCLUDE }>>(invoice: T) {
  const money = settle(invoice);
  return {
    ...invoice,
    status: money.status,
    paidAmount: money.paidAmount.toFixed(2),
    refundedAmount: money.refundedAmount.toFixed(2),
    balance: money.balance.toFixed(2),
    billingName: shownBillingName(invoice),
  };
}

/** Create and update answer with the invoice itself, without its relations. */
function bare(invoice: InvoiceRow) {
  const { opportunity: _opportunity, payments: _payments, ...row } = withMoney(invoice);
  return row;
}

async function loadInvoice(
  tx: Prisma.TransactionClient,
  tenantId: string,
  id: string,
  leadScope: Prisma.OpportunityWhereInput,
): Promise<InvoiceRow> {
  const invoice = await tx.invoice.findFirst({
    where: { id, tenantId, deletedAt: { equals: null }, opportunity: { is: leadScope } },
    include: INCLUDE,
  });
  if (!invoice) throw new ResourceNotFoundError();
  return invoice;
}

/** A malformed id names nothing. */
function invoiceId(id: string): string {
  try { return parseUuid(id, 'id'); } catch { throw new ResourceNotFoundError(); }
}

const clientName = ({ lead, contact }: InvoiceRow['opportunity']) =>
  usableName(lead.company) ?? (contact && !contact.deletedAt ? usableName(contact.company) : undefined);

/** The name on an invoice is the firm's at the moment it is sent. A rename later never changes it. */
const issuedBy = async (tx: Prisma.TransactionClient, tenantId: string, status?: InvoiceStatus) =>
  status === InvoiceStatus.SENT ? (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } })).name : undefined;

const NO_BILLING_NAME = 'Enter the billing name for this invoice. The client has no company name.';

const blank = (value: unknown) => value === undefined || value === null || value === '';
const orZero = (value: unknown) => (blank(value) ? 0 : value);

function parseStatus(value: unknown): InvoiceStatus | undefined {
  if (blank(value)) return undefined;
  if (!Object.values(InvoiceStatus).includes(value as InvoiceStatus)) {
    throw new ValidationError(`status must be one of: ${Object.values(InvoiceStatus).join(', ')}`);
  }
  return value as InvoiceStatus;
}

function parseAttachments(value: unknown): string[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError('Attachments must be a list.');
  return value.map(a => parseText(a, 'Attachment', 200)).filter((a): a is string => a !== undefined);
}

/** Text fields: absent leaves the value alone, empty clears it. */
function parseNotes(data: InvoiceInput) {
  const text = (key: string, label: string, max: number) =>
    data[key] === undefined ? undefined : parseText(data[key], label, max) ?? null;
  return {
    paymentTerms: text('paymentTerms', 'Payment terms', 200),
    internalNotes: text('internalNotes', 'Internal notes', 5000),
    invoiceNotes: text('invoiceNotes', 'Invoice notes', 5000),
    termsConditions: text('termsConditions', 'Terms and conditions', 5000),
    attachments: data.attachments === undefined ? undefined : parseAttachments(data.attachments),
  };
}

// Raw SQL: soft-deleted invoices keep their numbers, and the client extension would hide them.
// ponytail: no unique index because existing data may already hold duplicates; add one once
// scripts/billing-check.sql reports none.
async function assertNumberFree(tx: Prisma.TransactionClient, tenantId: string, number: string, exceptId?: string) {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM "Invoice" WHERE "tenantId" = ${tenantId}::uuid AND lower("invoiceNumber") = lower(${number})
      AND id IS DISTINCT FROM ${exceptId ?? null}::uuid LIMIT 1`;
  if (rows.length) throw new DuplicateResourceError(`Invoice number ${number} is already used.`);
}

async function nextNumber(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
  const [row] = await tx.$queryRaw<Array<{ n: bigint }>>`
    SELECT COALESCE(MAX(substring("invoiceNumber" from 5)::bigint), 0) + 1 AS n FROM "Invoice"
    WHERE "tenantId" = ${tenantId}::uuid AND "invoiceNumber" ~* '^INV-[0-9]{1,15}$'`;
  return `INV-${String(row!.n).padStart(6, '0')}`;
}

/** The deal a first invoice hangs off, when the client has none (same shape as LeadService.convertLead). */
async function createDeal(
  tx: Prisma.TransactionClient,
  ctx: UserContext,
  lead: { id: string; ownerId: string | null; expectedValue: Prisma.Decimal | null },
) {
  const opportunity = await tx.opportunity.create({
    data: {
      tenantId: ctx.tenantId,
      leadId: lead.id,
      ownerId: lead.ownerId ?? ctx.userId,
      title: 'Professional Services',
      value: lead.expectedValue ?? 0,
    },
  });
  await tx.pipeline.create({
    data: { tenantId: ctx.tenantId, opportunityId: opportunity.id, stage: opportunity.stage, enteredAt: new Date() },
  });
  return opportunity;
}

/**
 * `leadScope` (every method): Opportunity filter from parentLeadScope — for non-admins the invoice's
 * opportunity lead must be in the caller's lead view (the list embeds full lead + contact rows).
 * `{}` = tenant-only (Organization Admin, unchanged).
 */
export class InvoiceService {
  private auditService: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.auditService = new AuditService(prisma);
  }

  async createInvoice(
    ctx: UserContext,
    data: InvoiceInput,
    leadScope: Prisma.OpportunityWhereInput & { lead?: { is?: Prisma.LeadWhereInput } } = {},
  ) {
    const { tenantId, userId } = ctx;

    if ((!data.opportunityId && !data.leadId) || data.amount === undefined) {
      throw new ValidationError('opportunityId or leadId, and amount, are required.');
    }
    const opportunityId = data.opportunityId ? parseUuid(data.opportunityId, 'opportunityId') : undefined;
    const leadId = opportunityId ? undefined : parseUuid(data.leadId, 'leadId');
    const amount = parseMoney(data.amount, 'Amount');
    const taxPercentage = parsePercent(orZero(data.taxPercentage), 'Tax percentage');
    const discount = parseMoney(orZero(data.discount), 'Discount', { allowZero: true });
    const otherCharges = parseMoney(orZero(data.otherCharges), 'Other charges', { allowZero: true });
    const money = totals(amount, taxPercentage, discount, otherCharges);
    const typedStatus = parseStatus(data.status);
    const status = typedStatus ?? InvoiceStatus.DRAFT;
    if (status !== InvoiceStatus.DRAFT && status !== InvoiceStatus.SENT) {
      throw new ValidationError('A new invoice can only be a draft or sent.');
    }
    const invoiceDate = blank(data.invoiceDate) ? today() : parseDay(data.invoiceDate, 'Invoice date');
    const dueDate = blank(data.dueDate) ? null : parseDay(data.dueDate, 'Due date');
    if (dueDate && utcDay(dueDate) < utcDay(invoiceDate)) {
      throw new ValidationError('Due date cannot be before invoice date.');
    }
    const typedNumber = parseText(data.invoiceNumber, 'Invoice number', 200);
    const typedName = parseBillingName(data.billingName);
    const idempotencyKey = parseText(data.idempotencyKey, 'Request key', 100);
    const notes = parseNotes(data);

    return this.prisma.$transaction(async (tx) => {
      await lockBilling(tx, tenantId);

      const opportunity = opportunityId
        ? await tx.opportunity.findFirst({
            where: { id: opportunityId, tenantId, deletedAt: { equals: null }, ...leadScope },
            include: { lead: true },
          })
        : null;
      const lead = opportunityId ? opportunity?.lead : await tx.lead.findFirst({
        where: { AND: [{ id: leadId, tenantId, deletedAt: null }, leadScope.lead?.is ?? {}] },
      });
      if (!lead || lead.deletedAt) throw new ResourceNotFoundError();

      if (idempotencyKey) {
        const [same] = await tx.$queryRaw<Array<{
          id: string; opportunityId: string; leadId: string; deletedAt: Date | null;
        }>>`
          SELECT i.id, i."opportunityId", o."leadId", i."deletedAt"
          FROM "Invoice" i JOIN "Opportunity" o ON o.id = i."opportunityId"
          WHERE i."tenantId" = ${tenantId}::uuid AND i."idempotencyKey" = ${idempotencyKey}`;
        if (same) {
          const target = opportunityId ? same.opportunityId === opportunityId : same.leadId === leadId;
          if (!target || same.deletedAt) throw new DuplicateResourceError(SAVED_DIFFERENTLY);
          const stored = await loadInvoice(tx, tenantId, same.id, leadScope);
          const sent = {
            amount,
            taxPercentage,
            discount,
            otherCharges,
            invoiceNumber: typedNumber,
            invoiceDate: blank(data.invoiceDate) ? undefined : invoiceDate,
            dueDate: data.dueDate === undefined ? undefined : dueDate,
            billingName: typedName,
            status: typedStatus,
            ...notes,
          };
          if (!sameAsStored(sent, stored)) throw new DuplicateResourceError(SAVED_DIFFERENTLY);
          return bare(stored);
        }
      }

      const deal = opportunity ?? await tx.opportunity.findFirst({
        where: { tenantId, leadId, deletedAt: { equals: null } },
        orderBy: { createdAt: 'desc' },
      });
      const contact = deal?.contactId
        ? await tx.contact.findFirst({ where: { id: deal.contactId, tenantId, deletedAt: { equals: null } } })
        : null;
      const billingName = typedName ?? usableName(lead.company) ?? usableName(contact?.company);
      if (!billingName) throw new ValidationError(NO_BILLING_NAME);

      // The automatic one is checked too: past 15 digits it can no longer be counted up.
      const number = typedNumber ?? await nextNumber(tx, tenantId);
      await assertNumberFree(tx, tenantId, number);

      const billed = deal ?? await createDeal(tx, ctx, lead);
      const { id, invoiceNumber } = await tx.invoice.create({
        data: {
          tenantId,
          opportunityId: billed.id,
          invoiceNumber: number,
          invoiceDate,
          dueDate,
          amount,
          taxPercentage,
          discount,
          otherCharges,
          ...money,
          ...notes,
          billingName,
          idempotencyKey,
          status,
          issuerName: await issuedBy(tx, tenantId, status),
        },
      });

      if (!deal) {
        await this.auditService.appendInTx(tx, {
          tenantId,
          eventType: 'OPPORTUNITY_CREATED',
          entityType: 'Opportunity',
          entityId: billed.id,
          actorUserId: userId,
          operation: 'CREATE',
          payload: { title: billed.title, value: billed.value.toString(), leadId: billed.leadId },
        });
      }
      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'INVOICE_CREATED',
        entityType: 'INVOICE',
        entityId: id,
        actorUserId: userId,
        operation: 'CREATE',
        payload: { invoiceNumber, opportunityId: billed.id, amount, totalAmount: money.totalAmount, status },
      });

      return bare(await loadInvoice(tx, tenantId, id, leadScope));
    }, BILLING_TX);
  }

  async listInvoices(
    ctx: UserContext,
    filters?: { status?: InvoiceStatus; opportunityId?: string },
    leadScope: Prisma.OpportunityWhereInput = {},
  ) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        tenantId: ctx.tenantId,
        deletedAt: { equals: null },
        opportunity: { is: leadScope },
        opportunityId: filters?.opportunityId,
      },
      orderBy: NEWEST_FIRST,
      include: INCLUDE,
    });

    // The whole list: only for websites opened before pageInvoices existed. Status is worked out, so it is filtered here.
    return invoices
      .map(withMoney)
      .filter(i => !filters?.status || i.status === filters.status)
      .map(({ payments: _payments, ...invoice }) => invoice);
  }

  /** One piece of the list, with only what is shown and printed of the client. */
  async pageInvoices(ctx: UserContext, piece: Piece, leadScope: Prisma.OpportunityWhereInput = {}) {
    const { take, where } = pieceOf(piece);
    const rows = await this.prisma.invoice.findMany({
      where: { AND: [where], tenantId: ctx.tenantId, deletedAt: { equals: null }, opportunity: { is: leadScope } },
      orderBy: NEWEST_FIRST,
      take,
      include: PIECE_INCLUDE,
    });
    return cutPiece(rows, piece, (row) => {
      const { payments: _payments, ...invoice } = withMoney(row);
      return invoice;
    });
  }

  /**
   * The invoices a payment can be recorded against: sent, part-paid and overdue ones with money owing.
   * The database adds the payments up, because most invoices of an old firm are paid; settle() has the last word on each.
   */
  async listOwing({ tenantId }: UserContext, leadScope: Prisma.OpportunityWhereInput = {}) {
    // {} is the Organization Admin. For everyone else only invoices the list would show them are looked at.
    const own = Object.keys(leadScope).length === 0 ? null : (await this.prisma.invoice.findMany({
      where: { tenantId, deletedAt: { equals: null }, opportunity: { is: leadScope } },
      select: { id: true },
    })).map(i => i.id);

    const rows = await this.prisma.$queryRaw<Array<{
      id: string; invoiceNumber: string | null; billingName: string | null; status: InvoiceStatus;
      totalAmount: Prisma.Decimal; dueDate: Date | null; company: string | null; paid: Prisma.Decimal;
    }>>`
      SELECT i.id, i."invoiceNumber", i."billingName", i.status, i."totalAmount", i."dueDate", l.company, COALESCE(p.paid, 0) AS paid
      FROM "Invoice" i
      JOIN "Opportunity" o ON o.id = i."opportunityId"
      JOIN "Lead" l ON l.id = o."leadId"
      LEFT JOIN (
        SELECT "invoiceId", sum(amount) AS paid FROM "Payment"
        WHERE "tenantId" = ${tenantId}::uuid AND status = 'RECEIVED' AND "deletedAt" IS NULL GROUP BY 1
      ) p ON p."invoiceId" = i.id
      WHERE i."tenantId" = ${tenantId}::uuid AND i."deletedAt" IS NULL AND i.status <> 'CANCELLED'
        AND i."totalAmount" > COALESCE(p.paid, 0) AND (${own === null} OR i.id = ANY(${own ?? []}::uuid[]))
      ORDER BY i."createdAt" DESC, i.id DESC`;

    return rows.flatMap(({ company, paid, dueDate, ...row }) => {
      const money = settle({ ...row, dueDate, payments: [{ amount: paid, status: 'RECEIVED' }] });
      if (money.status === InvoiceStatus.DRAFT) return [];
      return [{
        ...row,
        status: money.status,
        paidAmount: money.paidAmount.toFixed(2),
        balance: money.balance.toFixed(2),
        billingName: shownBillingName({ billingName: row.billingName, opportunity: { lead: { company } } }),
      }];
    });
  }

  async getInvoiceById(ctx: UserContext, id: string, leadScope: Prisma.OpportunityWhereInput = {}) {
    return withMoney(await loadInvoice(this.prisma, ctx.tenantId, invoiceId(id), leadScope));
  }

  async updateInvoice(
    ctx: UserContext,
    rawId: string,
    data: InvoiceInput,
    leadScope: Prisma.OpportunityWhereInput = {},
  ) {
    const { tenantId, userId } = ctx;
    const id = invoiceId(rawId);

    const requested = parseStatus(data.status);
    const number = parseText(data.invoiceNumber, 'Invoice number', 200);
    const typedName = parseBillingName(data.billingName);
    const newInvoiceDate = blank(data.invoiceDate) ? undefined : parseDay(data.invoiceDate, 'Invoice date');
    const newDueDate = data.dueDate === undefined ? undefined
      : blank(data.dueDate) ? null : parseDay(data.dueDate, 'Due date');
    const amount = data.amount === undefined ? undefined : parseMoney(data.amount, 'Amount');
    const taxPercentage = data.taxPercentage === undefined ? undefined
      : parsePercent(orZero(data.taxPercentage), 'Tax percentage');
    const discount = data.discount === undefined ? undefined
      : parseMoney(orZero(data.discount), 'Discount', { allowZero: true });
    const otherCharges = data.otherCharges === undefined ? undefined
      : parseMoney(orZero(data.otherCharges), 'Other charges', { allowZero: true });
    const notes = parseNotes(data);
    // The version the caller was looking at, as the API returned it.
    const seen = data.updatedAt === undefined ? undefined
      : new Date(typeof data.updatedAt === 'string' ? data.updatedAt : NaN);
    if (seen && isNaN(seen.getTime())) throw new ValidationError('updatedAt must be a valid date and time.');

    const given = (...keys: string[]) => keys.some(k => data[k] !== undefined);

    return this.prisma.$transaction(async (tx) => {
      if (number) await lockBilling(tx, tenantId);
      await lockInvoice(tx, tenantId, id);
      const existing = await loadInvoice(tx, tenantId, id, leadScope);
      if (seen && seen.getTime() !== existing.updatedAt.getTime()) {
        throw new DuplicateResourceError('This invoice was changed after you opened it. Close this and open it again.');
      }
      const current = settle(existing);

      let status: InvoiceStatus | undefined;
      if (requested && requested !== current.status) {
        if (requested === InvoiceStatus.SENT && current.status === InvoiceStatus.DRAFT) {
          status = requested;
        } else if (requested === InvoiceStatus.CANCELLED) {
          if (current.paidAmount.gt(0)) throw new ValidationError('Refund the payments first, then cancel this invoice.');
          if (existing.payments.some(p => p.status === 'PENDING')) {
            throw new ValidationError('Mark the pending payment as received, failed or cancelled first.');
          }
          status = requested;
        } else {
          throw new ValidationError(
            `This invoice is ${statusWords(current.status)}, so it cannot be marked as ${statusWords(requested)}.`,
          );
        }
      }

      if (current.status !== InvoiceStatus.DRAFT && given(
        'invoiceNumber', 'invoiceDate', 'amount', 'taxPercentage', 'discount', 'otherCharges', 'billingName',
      )) {
        throw new ValidationError('Only a draft can be changed this way. Cancel this invoice and issue a new one.');
      }
      if (current.status === InvoiceStatus.CANCELLED
        && given('dueDate', 'paymentTerms', 'invoiceNotes', 'termsConditions', 'attachments')) {
        throw new ValidationError('A cancelled invoice can only take internal notes.');
      }

      if (newInvoiceDate || newDueDate) {
        const due = newDueDate !== undefined ? newDueDate : existing.dueDate;
        if (due && utcDay(due) < utcDay(newInvoiceDate ?? existing.invoiceDate)) {
          throw new ValidationError('Due date cannot be before invoice date.');
        }
      }

      // A draft's totals are recalculated when a money field is sent and when it is issued, so an
      // old draft cannot go out with whatever total was stored. Issued invoices are never recalculated.
      const zero = new Prisma.Decimal(0);
      const money = status === InvoiceStatus.SENT || given('amount', 'taxPercentage', 'discount', 'otherCharges')
        ? totals(
            amount ?? existing.amount,
            taxPercentage ?? existing.taxPercentage ?? zero,
            discount ?? existing.discount ?? zero,
            otherCharges ?? existing.otherCharges ?? zero,
          )
        : undefined;

      let billingName = typedName;
      if (status === InvoiceStatus.SENT && !billingName && !existing.billingName) {
        billingName = clientName(existing.opportunity);
        if (!billingName) throw new ValidationError(NO_BILLING_NAME);
      }

      if (number && number !== existing.invoiceNumber) await assertNumberFree(tx, tenantId, number, id);

      await orNotFound(tx.invoice.update({
        where: { id, tenantId, deletedAt: null, opportunity: { is: leadScope } },
        data: {
          invoiceNumber: number,
          invoiceDate: newInvoiceDate,
          dueDate: newDueDate,
          amount,
          taxPercentage,
          discount,
          otherCharges,
          ...money,
          ...notes,
          billingName,
          status,
          issuerName: await issuedBy(tx, tenantId, status),
        },
      }));
      const updated = await loadInvoice(tx, tenantId, id, leadScope);

      const snapshot = (i: InvoiceRow) => ({
        invoiceNumber: i.invoiceNumber, billingName: i.billingName, amount: i.amount,
        taxPercentage: i.taxPercentage, discount: i.discount, otherCharges: i.otherCharges,
        totalAmount: i.totalAmount, invoiceDate: i.invoiceDate, dueDate: i.dueDate, status: settle(i).status,
      });
      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'INVOICE_UPDATED',
        entityType: 'INVOICE',
        entityId: id,
        actorUserId: userId,
        operation: 'UPDATE',
        payload: { previous: snapshot(existing), new: snapshot(updated) },
      });

      return bare(updated);
    }, BILLING_TX);
  }

  async deleteInvoice(ctx: UserContext, rawId: string, leadScope: Prisma.OpportunityWhereInput = {}): Promise<void> {
    const { tenantId, userId } = ctx;
    const id = invoiceId(rawId);

    await this.prisma.$transaction(async (tx) => {
      await lockInvoice(tx, tenantId, id);
      const existing = await loadInvoice(tx, tenantId, id, leadScope);
      if (settle(existing).status !== InvoiceStatus.DRAFT || existing.payments.length) {
        throw new ValidationError('Only a draft with no payments can be deleted. Cancel this invoice instead.');
      }

      await orNotFound(tx.invoice.update({
        where: { id, tenantId, deletedAt: null, opportunity: { is: leadScope } },
        data: { deletedAt: new Date() },
      }));

      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'INVOICE_DELETED',
        entityType: 'INVOICE',
        entityId: id,
        actorUserId: userId,
        operation: 'DELETE',
        payload: { invoiceNumber: existing.invoiceNumber, totalAmount: existing.totalAmount },
      });
    }, BILLING_TX);
  }
}
