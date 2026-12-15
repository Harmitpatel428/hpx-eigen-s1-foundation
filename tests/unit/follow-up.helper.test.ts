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

import { followUpBucket, bucketRange, dayBounds } from '../../src/utils/follow-up.helper';

describe('followUpBucket — IST business day (BE-3)', () => {
  const lead = (iso: string, stage = 'FOLLOW_UP') => ({ followUpDate: new Date(iso), stage: stage as any });

  it('rolls over at 00:00 IST (18:30Z), not 05:30 IST', () => {
    const dated = lead('2026-12-14T00:00:00.000Z'); // date-only Dec 14
    expect(followUpBucket(dated, new Date('2026-12-14T18:29:59.999Z'))).toBe('DUE_TODAY'); // 23:59:59.999 IST Dec 14
    expect(followUpBucket(dated, new Date('2026-12-14T18:30:00.000Z'))).toBe('OVERDUE');   // 00:00 IST Dec 15
    expect(followUpBucket(dated, new Date('2026-12-14T23:59:00.000Z'))).toBe('OVERDUE');   // 05:29 IST — UTC rule said DUE_TODAY
  });

  it('is invariant to how the day was stored (UTC midnight, IST midnight, time-bearing)', () => {
    const forms = ['2026-12-15T00:00:00.000Z', '2026-12-14T18:30:00.000Z', '2026-12-15T04:51:00.000Z'];
    for (const [now, expected] of [
      ['2026-12-14T06:00:00Z', 'UPCOMING'], ['2026-12-15T06:00:00Z', 'DUE_TODAY'], ['2026-12-16T06:00:00Z', 'OVERDUE'],
    ] as const) {
      for (const f of forms) expect(followUpBucket(lead(f), new Date(now))).toBe(expected);
    }
  });

  it('no bucket for a null date or a non-follow-up stage (legacy rows breaking the invariant)', () => {
    expect(followUpBucket({ followUpDate: null, stage: 'FOLLOW_UP' as any })).toBeNull();
    expect(followUpBucket(lead('2020-01-01T00:00:00Z', 'QUALIFIED'))).toBeNull();
  });

  it('bucketRange and followUpBucket are one definition (sweep across a day boundary)', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    const inRange = (d: Date, r: { lt?: Date; gte?: Date }) => (!r.gte || d >= r.gte) && (!r.lt || d < r.lt);
    for (let t = Date.parse('2026-12-13T00:00:00Z'); t < Date.parse('2026-12-18T00:00:00Z'); t += 15 * 60_000) {
      const d = new Date(t);
      const b = followUpBucket({ followUpDate: d, stage: 'FOLLOW_UP' as any }, now)!;
      for (const k of ['OVERDUE', 'DUE_TODAY', 'UPCOMING'] as const) {
        expect(inRange(d, bucketRange(k, now) as any)).toBe(k === b);
      }
    }
    expect(dayBounds(now).todayStart.toISOString()).toBe('2026-12-14T18:30:00.000Z');
    expect(dayBounds(now).tomorrowStart.toISOString()).toBe('2026-12-15T18:30:00.000Z');
  });
});
