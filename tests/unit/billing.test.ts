/** Billing rules the HTTP log cannot reach: clock edges, rounding, and rows written by the old code. */
import { describe, it, expect } from '@jest/globals';
import { Prisma } from '@prisma/client';
import { formatInr, isFutureDay, parseDay, settle, totals, usableName } from '../../src/domain/billing';

const D = (v: number | string) => new Prisma.Decimal(v);
const oneAmIndia = new Date('2026-12-22T19:30:00.000Z'); // 01:00 on 23 December in India
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const invoice = (over: object = {}) =>
  ({ status: 'SENT' as const, totalAmount: D(100), dueDate: null, payments: [], ...over });

describe('billing rules', () => {
  it('today in India is not a future day at 01:00, tomorrow is', () => {
    expect(isFutureDay(day('2026-12-23'), oneAmIndia)).toBe(false);
    expect(isFutureDay(day('2026-12-24'), oneAmIndia)).toBe(true);
  });

  it('is overdue from the day after the due day, by the Indian calendar', () => {
    expect(settle(invoice({ dueDate: day('2026-12-22') }), oneAmIndia).status).toBe('OVERDUE');
    expect(settle(invoice({ dueDate: day('2026-12-23') }), oneAmIndia).status).toBe('SENT');
  });

  it('keeps the written calendar day of a date sent with a time', () => {
    expect(parseDay('2026-12-23T00:00:00+05:30', 'd')).toEqual(day('2026-12-23'));
    expect(() => parseDay('2026-02-30', 'd')).toThrow();
    expect(() => parseDay('2026-12-23Tnoon', 'd')).toThrow();
  });

  it('does not accept a placeholder as a billing name', () => {
    expect(['N/A', ' n/a ', '-', 'Company NOT set'].map(usableName)).toEqual([undefined, undefined, undefined, undefined]);
    expect(usableName(' Nanda Traders ')).toBe('Nanda Traders');
  });

  it('rounds half a paisa up', () => {
    expect(totals(D('2.50'), D(1), D(0), D(0)).taxAmount.toFixed(2)).toBe('0.03');
    expect(totals(D('100.50'), D(1), D(0), D(0)).totalAmount.toFixed(2)).toBe('101.51');
  });

  it('reads an old PAID row with no payments as unpaid', () => {
    const s = settle(invoice({ status: 'PAID' }));
    expect([s.status, s.balance.toFixed(2)]).toEqual(['SENT', '100.00']);
  });

  it('writes rupees with Indian grouping', () => {
    expect([formatInr(D(100000)), formatInr(D('12345678.5')), formatInr(D(999))])
      .toEqual(['₹1,00,000.00', '₹1,23,45,678.50', '₹999.00']);
  });
});
