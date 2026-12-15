import { normalizeFollowUpDate, businessDay } from '../../src/utils/follow-up.helper';

describe('normalizeFollowUpDate — UTC midnight of the IST calendar day', () => {
  it.each([
    ['2026-12-15', '2026-12-15T00:00:00.000Z'],
    ['2026-12-15T10:21:00+05:30', '2026-12-15T00:00:00.000Z'],
    ['2026-12-14T18:30:00Z', '2026-12-15T00:00:00.000Z'],
    ['2026-12-14T18:29:59.999Z', '2026-12-14T00:00:00.000Z'],
    ['2026-12-15T23:59:00+05:30', '2026-12-15T00:00:00.000Z'],
  ])('%s → %s', (input, out) => {
    expect(normalizeFollowUpDate(input).toISOString()).toBe(out);
    expect(normalizeFollowUpDate(new Date(input)).toISOString()).toBe(out);
  });

  it('is idempotent', () => {
    const once = normalizeFollowUpDate('2026-12-15T10:21:00+05:30');
    expect(normalizeFollowUpDate(once)).toEqual(once);
  });

  it('rejects an invalid date with a ValidationError', () => {
    expect(() => normalizeFollowUpDate('not-a-date')).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('businessDay does not depend on the machine timezone', () => {
    expect(businessDay(new Date('2026-12-14T18:30:00Z'))).toBe('2026-12-15');
    expect(businessDay(new Date('2026-12-14T04:51:00Z'))).toBe('2026-12-14');
  });
});
