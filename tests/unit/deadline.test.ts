import { actualError, proposedError, suggestProposed } from '../../src/domain/deadline';
import { toKey } from '../../src/services/case-planning.dates';
import cases from './deadline.cases.json';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const cal = { workingWeekdays: cases.calendar.workingWeekdays, holidays: new Set(cases.calendar.holidays) };
const today = day('2027-01-18');

describe('the Proposed Date we suggest', () => {
  it.each(cases.suggest as [string, string, string | null][])('Actual Date %s, typed on %s: %s', (actual, on, expected) => {
    const s = suggestProposed(day(actual), day(on), cal);
    expect(s && toKey(s)).toBe(expected);
  });
});

describe('what is wrong with a date', () => {
  it.each(cases.proposedError as [string, string | null][])('Proposed Date %s: %s', (proposed, expected) => {
    expect(proposedError(day(proposed), day('2027-01-29'), today, cal)).toBe(expected);
  });
  it.each(cases.actualError as [string, string | null][])('Actual Date %s: %s', (actual, expected) => {
    expect(actualError(day(actual), today)).toBe(expected);
  });
});
