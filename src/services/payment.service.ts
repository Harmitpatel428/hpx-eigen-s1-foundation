import { PrismaClient, PaymentMethod, Prisma, PaymentStatus, InvoiceStatus } from '@prisma/client';
import { AuditService } from './audit.service';
import { DuplicateResourceError, ResourceNotFoundError, ValidationError } from '../types/exceptions';
import { BILLING_TX, lockInvoice, shownBillingName, UserContext } from './invoice.service';
import { orNotFound } from '../utils/atomic-scope';
import { cutPiece, NEWEST_FIRST, Piece, pieceOf } from '../utils/piece.helper';
import {
  formatInr, isFutureDay, parseDay, parseMoney, parseText, parseUuid, sameAsStored, SAVED_DIFFERENTLY, settle, statusWords, today, utcDay,
} from '../domain/billing';

/** Payment → invoice → opportunity filter; `leadScope` from parentLeadScope ({} = Organization Admin, unchanged). */
const viaInvoice = (leadScope: Prisma.OpportunityWhereInput) =>
  ({ invoice: { is: { opportunity: { is: leadScope } } } });

const INCLUDE = {
  invoice: {
    select: {
      id: true, invoiceNumber: true, billingName: true,
      opportunity: { select: { lead: { select: { company: true } } } },
    },
  },
} satisfies Prisma.PaymentInclude;

/** A payment as answered: its invoice's number and billing name, nothing else of the client. */
function view({ invoice, ...payment }: Prisma.PaymentGetPayload<{ include: typeof INCLUDE }>) {
  const { id, invoiceNumber } = invoice;
  return { ...payment, invoice: { id, invoiceNumber, billingName: shownBillingName(invoice) } };
}

/** Request body: nothing in it is trusted until parsed. */
export type PaymentInput = Record<string, unknown>;

/** Statuses that claim part of the balance. */
const CLAIMING: PaymentStatus[] = ['PENDING', 'RECEIVED'];

const NEXT_STATUS: Partial<Record<PaymentStatus, PaymentStatus[]>> = {
  PENDING: ['RECEIVED', 'FAILED', 'CANCELLED'],
  RECEIVED: ['REFUNDED'],
};

function parseEnum<T extends string>(values: Record<string, T>, value: unknown, label: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!Object.values(values).includes(value as T)) {
    throw new ValidationError(`${label} must be one of: ${Object.values(values).join(', ')}`);
  }
  return value as T;
}

function parsePaidAt(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const paidAt = parseDay(value, 'Payment date');
  if (isFutureDay(paidAt)) throw new ValidationError('Payment date cannot be in the future.');
  return paidAt;
}

/** Text fields: absent leaves the value alone, empty clears it. */
function parseDetails(data: PaymentInput) {
  const text = (key: string, label: string, max = 200) =>
    data[key] === undefined ? undefined : parseText(data[key], label, max) ?? null;
  return {
    referenceNumber: text('referenceNumber', 'Reference number'),
    bankName: text('bankName', 'Bank name'),
    chequeNumber: text('chequeNumber', 'Cheque number'),
    receivedBy: text('receivedBy', 'Received by'),
    notes: text('notes', 'Notes', 5000),
    attachmentUrl: text('attachmentUrl', 'Attachment'),
  };
}

function assertWithinBalance(amount: Prisma.Decimal, balance: Prisma.Decimal) {
  if (amount.gt(balance)) {
    throw new ValidationError(`Amount cannot be more than the remaining balance of ${formatInr(balance)}.`);
  }
}

/** A malformed id names nothing. */
function paymentId(id: string): string {
  try { return parseUuid(id, 'id'); } catch { throw new ResourceNotFoundError(); }
}

export class PaymentService {
  private auditService: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.auditService = new AuditService(prisma);
  }

  async createPayment(
    ctx: UserContext,
    data: PaymentInput,
    leadScope: Prisma.OpportunityWhereInput = {}, // parentLeadScope: invoice's opportunity lead in the caller's view
  ) {
    const { tenantId, userId } = ctx;

    if (!data.invoiceId || data.amount === undefined) {
      throw new ValidationError('invoiceId and amount are required.');
    }
    const invoiceId = parseUuid(data.invoiceId, 'invoiceId');
    const amount = parseMoney(data.amount, 'Amount');
    const typedMethod = parseEnum(PaymentMethod, data.method, 'method');
    const typedStatus = parseEnum(PaymentStatus, data.status, 'status');
    const typedPaidAt = parsePaidAt(data.paidAt);
    const method = typedMethod ?? PaymentMethod.CASH;
    const status = typedStatus ?? PaymentStatus.PENDING;
    const paidAt = typedPaidAt ?? today();
    const details = parseDetails(data);
    const idempotencyKey = parseText(data.idempotencyKey, 'Request key', 100);

    const inScope = { id: invoiceId, tenantId, deletedAt: { equals: null }, opportunity: { is: leadScope } };
    // So a caller who cannot see the invoice never locks it; it is read again under the lock.
    if (!await this.prisma.invoice.findFirst({ where: inScope, select: { id: true } })) {
      throw new ResourceNotFoundError();
    }

    return this.prisma.$transaction(async (tx) => {
      await lockInvoice(tx, tenantId, invoiceId);
      const invoice = await tx.invoice.findFirst({
        where: inScope,
        include: { payments: { where: { deletedAt: { equals: null } } } },
      });
      if (!invoice) throw new ResourceNotFoundError();

      if (idempotencyKey) {
        // Raw SQL so a deleted payment still holds its key.
        const [same] = await tx.$queryRaw<Array<{ id: string; invoiceId: string; deletedAt: Date | null }>>`
          SELECT id, "invoiceId", "deletedAt" FROM "Payment"
          WHERE "tenantId" = ${tenantId}::uuid AND "idempotencyKey" = ${idempotencyKey}`;
        if (same) {
          if (same.invoiceId !== invoiceId || same.deletedAt) throw new DuplicateResourceError(SAVED_DIFFERENTLY);
          const stored = (await tx.payment.findFirst({ where: { id: same.id, tenantId }, include: INCLUDE }))!;
          const sent = { amount, method: typedMethod, status: typedStatus, paidAt: typedPaidAt, ...details };
          if (!sameAsStored(sent, stored)) throw new DuplicateResourceError(SAVED_DIFFERENTLY);
          return view(stored);
        }
      }

      const reference = details.referenceNumber?.toLowerCase();
      if (reference && invoice.payments.some(p =>
        CLAIMING.includes(p.status) && p.referenceNumber?.trim().toLowerCase() === reference)) {
        throw new DuplicateResourceError('A payment with this reference number is already recorded on this invoice.');
      }

      const current = settle(invoice);
      if (current.status === InvoiceStatus.CANCELLED) throw new ValidationError('This invoice is cancelled.');
      if (current.status === InvoiceStatus.DRAFT) throw new ValidationError('Mark the invoice as sent first.');
      if (!CLAIMING.includes(status) && status !== PaymentStatus.FAILED) {
        throw new ValidationError('A new payment can only be pending, received or failed.');
      }
      if (CLAIMING.includes(status)) assertWithinBalance(amount, current.balance);

      const payment = await tx.payment.create({
        data: { tenantId, invoiceId, amount, method, status, paidAt, ...details, idempotencyKey },
        include: INCLUDE,
      });

      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'PAYMENT_CREATED',
        entityType: 'PAYMENT',
        entityId: payment.id,
        actorUserId: userId,
        operation: 'CREATE',
        payload: { invoiceId, amount, method, status },
      });

      return view(payment);
    }, BILLING_TX).catch((err) => {
      // The same key sent for two invoices at once: each holds its own row lock, the index decides.
      if (idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new DuplicateResourceError(SAVED_DIFFERENTLY);
      }
      throw err;
    });
  }

  async listPayments(
    ctx: UserContext,
    filters?: { invoiceId?: string; method?: PaymentMethod },
    leadScope: Prisma.OpportunityWhereInput = {},
  ) {
    const payments = await this.prisma.payment.findMany({
      where: {
        tenantId: ctx.tenantId,
        deletedAt: { equals: null },
        ...viaInvoice(leadScope),
        invoiceId: filters?.invoiceId,
        method: filters?.method,
      },
      orderBy: NEWEST_FIRST,
      include: INCLUDE,
    });
    return payments.map(view);
  }

  /** One piece of the list. */
  async pagePayments(ctx: UserContext, piece: Piece, leadScope: Prisma.OpportunityWhereInput = {}) {
    const { take, where } = pieceOf(piece);
    const rows = await this.prisma.payment.findMany({
      where: { AND: [where], tenantId: ctx.tenantId, deletedAt: { equals: null }, ...viaInvoice(leadScope) },
      orderBy: NEWEST_FIRST,
      take,
      include: INCLUDE,
    });
    return cutPiece(rows, piece, view);
  }

  async getPaymentById(ctx: UserContext, id: string, leadScope: Prisma.OpportunityWhereInput = {}) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId(id), tenantId: ctx.tenantId, deletedAt: { equals: null }, ...viaInvoice(leadScope) },
      include: INCLUDE,
    });

    if (!payment) {
      throw new ResourceNotFoundError();
    }
    return view(payment);
  }

  /** Lock the payment's invoice row, then read the payment again. */
  private async lockPayment(
    tx: Prisma.TransactionClient,
    tenantId: string,
    id: string,
    invoiceId: string,
    leadScope: Prisma.OpportunityWhereInput,
  ) {
    await lockInvoice(tx, tenantId, invoiceId);
    const payment = await tx.payment.findFirst({
      where: { id, tenantId, deletedAt: { equals: null }, ...viaInvoice(leadScope) },
    });
    if (!payment) throw new ResourceNotFoundError();
    return payment;
  }

  async updatePayment(
    ctx: UserContext,
    rawId: string,
    data: PaymentInput,
    leadScope: Prisma.OpportunityWhereInput = {},
  ) {
    const { tenantId, userId } = ctx;

    const amount = data.amount === undefined ? undefined : parseMoney(data.amount, 'Amount');
    const method = parseEnum(PaymentMethod, data.method, 'method');
    const requested = parseEnum(PaymentStatus, data.status, 'status');
    const paidAt = parsePaidAt(data.paidAt);
    const details = parseDetails(data);

    const { id, invoiceId } = await this.getPaymentById(ctx, rawId, leadScope);

    return this.prisma.$transaction(async (tx) => {
      const existing = await this.lockPayment(tx, tenantId, id, invoiceId, leadScope);

      const status = requested ?? existing.status;
      const statusChanged = status !== existing.status;
      if (statusChanged && !NEXT_STATUS[existing.status]?.includes(status)) {
        throw new ValidationError(
          `This payment is ${statusWords(existing.status)}, so it cannot be marked as ${statusWords(status)}.`,
        );
      }

      const amountChanged = !!amount && !amount.equals(existing.amount);
      const methodChanged = !!method && method !== existing.method;
      const dateChanged = !!paidAt && (!existing.paidAt || utcDay(paidAt) !== utcDay(existing.paidAt));
      if ((amountChanged || methodChanged || dateChanged)
        && !(CLAIMING.includes(existing.status) && CLAIMING.includes(status))) {
        throw new ValidationError('The amount, method and date can only be changed on a pending or received payment.');
      }

      if (CLAIMING.includes(status) && (amountChanged || statusChanged)) {
        const invoice = await tx.invoice.findFirst({
          where: { id: invoiceId, tenantId, deletedAt: { equals: null } },
          include: { payments: { where: { deletedAt: { equals: null }, id: { not: id } } } },
        });
        if (!invoice) throw new ResourceNotFoundError();
        if (invoice.status === InvoiceStatus.CANCELLED) throw new ValidationError('This invoice is cancelled.');
        assertWithinBalance(amount ?? existing.amount, settle(invoice).balance);
      }

      const updated = await orNotFound(tx.payment.update({
        where: { id, tenantId, deletedAt: null, ...viaInvoice(leadScope) },
        data: { amount, method, status: requested, paidAt, ...details },
        include: INCLUDE,
      }));

      const snapshot = (p: typeof existing) =>
        ({ amount: p.amount, status: p.status, method: p.method, paidAt: p.paidAt });
      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'PAYMENT_UPDATED',
        entityType: 'PAYMENT',
        entityId: id,
        actorUserId: userId,
        operation: 'UPDATE',
        payload: { previous: snapshot(existing), new: snapshot(updated) },
      });

      return view(updated);
    }, BILLING_TX);
  }

  async deletePayment(ctx: UserContext, rawId: string, leadScope: Prisma.OpportunityWhereInput = {}): Promise<void> {
    const { tenantId, userId } = ctx;
    const { id, invoiceId } = await this.getPaymentById(ctx, rawId, leadScope);

    await this.prisma.$transaction(async (tx) => {
      const existing = await this.lockPayment(tx, tenantId, id, invoiceId, leadScope);
      if (existing.status === PaymentStatus.REFUNDED) {
        throw new ValidationError('A refunded payment is part of the money record and cannot be deleted.');
      }

      await orNotFound(tx.payment.update({
        where: { id, tenantId, deletedAt: null, ...viaInvoice(leadScope) },
        data: { deletedAt: new Date() },
      }));

      await this.auditService.appendInTx(tx, {
        tenantId,
        eventType: 'PAYMENT_DELETED',
        entityType: 'PAYMENT',
        entityId: id,
        actorUserId: userId,
        operation: 'DELETE',
        payload: { invoiceId, amount: existing.amount, status: existing.status },
      });
    }, BILLING_TX);
  }
}
