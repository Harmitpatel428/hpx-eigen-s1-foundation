/**
 * The two dates of a component: the government's Actual Date and our earlier Proposed Date.
 * Pure rules, days are UTC midnight. The website has a copy in hpx-eigen-frontend/src/domain/deadline.ts
 * for quick answers while typing; this one decides. Both run against the same deadline.cases.json.
 */
import { addWorkingDays, isWorkingDay, PlanningCalendar, subtractWorkingDays, toKey } from '../services/case-planning.dates';

/** Office days kept between the Proposed Date and the last office day before the Actual Date. */
export const MIN_SAFETY = 3;
export const SUGGESTED = 5;

const YEARS = 10;
const dmy = (d: Date) => toKey(d).split('-').reverse().join('/');

/** Ask this before anything that counts days: a year like 9999 would be counted day by day. */
export function actualError(actual: Date, today: Date): string | null {
  const edge = (years: number) => Date.UTC(today.getUTCFullYear() + years, today.getUTCMonth(), today.getUTCDate());
  return actual.getTime() < edge(-YEARS) || actual.getTime() > edge(YEARS) ? 'Check the year of the Actual Date.' : null;
}

/** The last day the office is open on or before the Actual Date. */
export function lastOfficeDay(actual: Date, cal: PlanningCalendar): Date {
  return isWorkingDay(actual, cal) ? actual : subtractWorkingDays(actual, 1, cal);
}

const latestProposed = (actual: Date, cal: PlanningCalendar) => subtractWorkingDays(lastOfficeDay(actual, cal), MIN_SAFETY, cal);

/** SUGGESTED safety days, fewer when time is short, null when not even MIN_SAFETY fit. */
export function suggestProposed(actual: Date, today: Date, cal: PlanningCalendar): Date | null {
  const wished = subtractWorkingDays(lastOfficeDay(actual, cal), SUGGESTED, cal);
  if (wished >= today) return wished;
  if (latestProposed(actual, cal) < today) return null;
  return isWorkingDay(today, cal) ? today : addWorkingDays(today, 1, cal);
}

export function proposedError(proposed: Date, actual: Date, today: Date, cal: PlanningCalendar): string | null {
  if (proposed < today) return 'The Proposed Date is in the past.';
  if (proposed >= actual) return 'The Proposed Date must be before the Actual Date.';
  if (!isWorkingDay(proposed, cal)) return `The office is closed on ${dmy(proposed)}. Choose a working day.`;
  const latest = latestProposed(actual, cal);
  return proposed > latest ? `Keep at least ${MIN_SAFETY} safety days. The latest day you can choose is ${dmy(latest)}.` : null;
}
