/** Money and date rules for invoices and payments. Pure: no database. */
import { InvoiceStatus, PaymentStatus, Prisma } from '@prisma/client';
import { ValidationError } from '../types/exceptions';
import { businessDay } from '../utils/follow-up.helper';

const Decimal = Prisma.Decimal;
type Money = Prisma.Decimal;

export function parseMoney(value: unknown, label: string, opts: { allowZero?: boolean } = {}): Money {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).replace(/,/g, '') : '';
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(text)) {
    throw new ValidationError(`${label} must be a number with at most two decimal places.`);
  }
  const money = new Decimal(text);
  if (!opts.allowZero && money.isZero()) throw new ValidationError(`${label} must be greater than zero.`);
  return money;
}

export function parsePercent(value: unknown, label: string): Money {
  const percent = parseMoney(value, label, { allowZero: true });
  if (percent.gt(100)) throw new ValidationError(`${label} must be between 0 and 100.`);
  return percent;
}

/** Years 1900-2999 only, so nothing the database cannot store gets through. */
export function parseDay(value: unknown, label: string): Date {
  const match = typeof value === 'string' ? /^((?:19|2\d)\d\d-\d\d-\d\d)(T.*)?$/.exec(value) : null;
  // The written day is the day meant: a time or offset must not move it.
  const day = new Date(match ? `${match[1]}T00:00:00.000Z` : NaN);
  // JavaScript rolls 30 February over into March; refuse it instead.
  if (!match || isNaN(Date.parse(match[0])) || !day.toJSON()?.startsWith(match[1]!)) {
    throw new ValidationError(`${label} must be a valid date.`);
  }
  return day;
}

export function parseText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  // PostgreSQL cannot store a NUL character.
  if (typeof value !== 'string' || value.includes('\u0000')) throw new ValidationError(`${label} must be text.`);
  const text = value.trim();
  if (text.length > max) throw new ValidationError(`${label} must be at most ${max} characters.`);
  return text || undefined;
}

export function parseUuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ValidationError(`${label} must be a valid UUID.`);
  }
  return value.toLowerCase();
}

const PLACEHOLDER_NAMES = ['-', 'n/a', 'company not set'];
const isPlaceholderName = (name: string) => PLACEHOLDER_NAMES.includes(name.toLowerCase());

/** A client name that can be printed on an invoice, or undefined. */
export function usableName(name: string | null | undefined): string | undefined {
  const text = name?.trim();
  return text && !isPlaceholderName(text) ? text : undefined;
}

export function parseBillingName(value: unknown): string | undefined {
  const name = parseText(value, 'Billing name', 200);
  if (name && isPlaceholderName(name)) throw new ValidationError('Billing name must be the name of the client.');
  return name;
}

/** Tax is on the amount after discount; other charges are not taxed. */
export function totals(amount: Money, taxPercentage: Money, discount: Money, otherCharges: Money) {
  if (discount.gt(amount)) throw new ValidationError('Discount cannot be more than the amount.');
  const taxable = amount.minus(discount);
  const taxAmount = taxable.times(taxPercentage).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalAmount = taxable.plus(taxAmount).plus(otherCharges);
  if (!totalAmount.gt(0)) throw new ValidationError('Total must be greater than zero.');
  if (totalAmount.gte('1e16')) throw new ValidationError('Total is too large.');
  return { taxAmount, totalAmount };
}

/** A status as a person would say it: PARTIALLY_PAID is "partially paid". */
export const statusWords = (status: string) => status.toLowerCase().replace('_', ' ');

/** Stored dates are UTC midnight of their calendar day. */
export const utcDay = (day: Date) => day.toISOString().slice(0, 10);

/** Today in India, as stored. */
export const today = (now = new Date()) => new Date(`${businessDay(now)}T00:00:00.000Z`);

export const isFutureDay = (day: Date, now = new Date()) => utcDay(day) > businessDay(now);

export const SAVED_DIFFERENTLY = 'This was already saved with different details. Check the list before trying again.';

/**
 * A repeated save gets the stored record back only if nothing it sends differs from it.
 * `sent` holds parsed values; undefined means the request left the field to the server.
 */
export function sameAsStored(sent: Record<string, unknown>, stored: Record<string, unknown>): boolean {
  const comparable = (v: unknown) =>
    Decimal.isDecimal(v) ? v.toFixed(2) : v instanceof Date ? utcDay(v) : JSON.stringify(v ?? null);
  return Object.entries(sent).every(([key, v]) => v === undefined || comparable(v) === comparable(stored[key]));
}

/** What an invoice is worth now. `payments` must be the live (not deleted) ones. */
export function settle(
  invoice: {
    status: InvoiceStatus;
    totalAmount: Money;
    dueDate: Date | null;
    payments: { amount: Money; status: PaymentStatus }[];
  },
  now = new Date(),
) {
  const sum = (status: PaymentStatus) =>
    invoice.payments.filter(p => p.status === status).reduce((acc, p) => acc.plus(p.amount), new Decimal(0));
  const paidAmount = sum('RECEIVED');
  const refundedAmount = sum('REFUNDED');
  const balance = invoice.totalAmount.minus(paidAmount);

  let status: InvoiceStatus;
  if (invoice.status === 'CANCELLED' || (invoice.status === 'DRAFT' && paidAmount.isZero())) status = invoice.status;
  else if (balance.lte(0)) status = 'PAID';
  else if (invoice.dueDate && utcDay(invoice.dueDate) < businessDay(now)) status = 'OVERDUE';
  else status = paidAmount.gt(0) ? 'PARTIALLY_PAID' : 'SENT';

  return { status, paidAmount, refundedAmount, balance };
}

/** ₹1,00,000.00 (Indian grouping, without going through a float). */
export function formatInr(value: Money): string {
  const [whole, paise] = value.abs().toFixed(2).split('.') as [string, string];
  const grouped = whole.length > 3
    ? `${whole.slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ',')},${whole.slice(-3)}`
    : whole;
  return `${value.isNegative() && !value.isZero() ? '-' : ''}₹${grouped}.${paise}`;
}
