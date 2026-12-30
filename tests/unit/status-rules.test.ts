import { describe, it, expect } from '@jest/globals';
import { archiveError, daysLate, listError, pathFrom, StatusRule, urgencyOf, usualNext } from '../../src/domain/status-rules';
import { DEFAULT_STATUSES } from '../../src/domain/default-statuses';

const list = (): StatusRule[] => DEFAULT_STATUSES.map((s, i) => ({ id: String(i + 1), stage: s.stage, name: s.name, displayOrder: i + 1, autoNextId: s.to ? String(s.to) : null, startsNextCycle: !!s.cycle, finishes: false, archived: false }));
/** The list with one status changed, and what the rules say to it. */
const change = (id: number, over: Partial<StatusRule>) => { const l = list(), i = id - 1; l[i] = { ...l[i], ...over }; return listError(l, l[i]); };
const ends = (id: number) => pathFrom(list(), list()[id - 1]).path.map(s => Number(s.id));

describe('the default list', () => {
  it('has 20 allowed statuses, three automatic moves, one cycle start and none that finishes', () => {
    const l = list();
    expect([l.length, l.filter(s => s.autoNextId).length, l.filter(s => s.startsNextCycle).map(s => s.name)]).toEqual([20, 3, ['Subsidy Claim Approved']]);
    l.forEach(s => expect(listError(l, s)).toBeNull());
  });
  it('9 moves on to 6, 19 to 16, 20 to 14; others stay', () => {
    expect([9, 19, 20, 7].map(ends)).toEqual([[9, 6], [19, 16], [20, 14], [7]]);
  });
});

describe('the usual next', () => {
  it('is the next one, crosses from Application to Claim, and ends after the last', () => {
    expect([null, '1', '13', '20', 'of another list'].map(id => usualNext(list(), id)?.id ?? null)).toEqual(['1', '2', '14', null, '1']);
  });
  it('skips archived ones, also when the present one is archived', () => {
    const l = list(); l[13].archived = true; l[12].archived = true;
    expect(usualNext(l, '12')!.id).toBe('15');
    expect(usualNext(l, '13')!.id).toBe('15');
  });
});

describe('what a firm cannot set up', () => {
  it.each<[string, number, Partial<StatusRule>, string]>([
    ['itself', 6, { autoNextId: '6' }, 'round for ever: DIC/IC IN PROCESS → DIC/IC IN PROCESS.'],
    ['a circle of two', 6, { autoNextId: '9' }, 'round for ever'],
    ['a circle through a cycle start', 14, { autoNextId: '20' }, 'round for ever'],
    ['finish and next cycle', 20, { finishes: true }, 'not both'],
    ['finish and move on', 9, { finishes: true }, 'cannot move on'],
    ['next cycle without a target', 20, { autoNextId: null }, 'begins with'],
    ['a cycle that begins with a finish', 14, { finishes: true }, 'cannot begin'],
    ['a cycle that begins with a cycle start', 14, { autoNextId: '15', startsNextCycle: true }, 'cannot begin'],
    ['a target outside the list', 1, { autoNextId: 'x' }, 'of this list'],
    ['the name of another, ignoring case and spaces', 1, { name: ' visit   completed ' }, 'already has a status called “Visit Completed”'],
    ['an empty name', 1, { name: '  ' }, 'Enter a name'],
    ['81 characters', 1, { name: 'x'.repeat(81) }, 'At most 80'],
  ])('%s', (_n, id, over, words) => expect(change(id, over)).toContain(words));
  it('80 characters, and the same name in the other stage, are fine', () => {
    expect(change(1, { name: 'x'.repeat(80) })).toBeNull();
    expect(change(16, { name: 'DIC/IC in process' })).toBeNull();
  });
  it('refuses to archive a target of a move and the last one', () => {
    expect(archiveError(list(), '6')).toContain('“Query Replied Submitted” moves on to it');
    expect(archiveError(list(), '1')).toBeNull();
    expect(archiveError([list()[0]], '1')).toContain('the last one');
  });
});

describe('days', () => {
  const d = (n: number) => new Date(Date.UTC(2026, 11, 30 + n));
  it.each([[-1, 'OVERDUE'], [0, 'WEEK'], [2, 'WEEK'], [3, 'WEEK'], [7, 'WEEK'], [8, 'ON_TRACK']])('Proposed Date in %i days: %s', (n, u) => {
    expect(urgencyOf({ proposedDate: d(n), actualDate: d(40), assigned: true }, d(0))).toBe(u);
  });
  it('without dates it needs them once somebody has it; an old row counts to its Actual Date', () => {
    expect([true, false].map(assigned => urgencyOf({ proposedDate: null, actualDate: null, assigned }, d(0)))).toEqual(['NO_DATES', 'ON_TRACK']);
    expect(urgencyOf({ proposedDate: null, actualDate: d(-1), assigned: true }, d(0))).toBe('OVERDUE');
  });
  it('late counts from the Proposed Date; no dates is no claim', () => {
    expect([daysLate(d(3), { proposedDate: d(0), actualDate: d(9) }), daysLate(d(0), { proposedDate: d(0), actualDate: d(9) }), daysLate(d(0), null)]).toEqual([3, 0, null]);
  });
});
