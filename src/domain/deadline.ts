/**
 * The two dates of a component: the government's Actual Date and our earlier Proposed Date.
 * Pure rules, days are UTC midnight. The website has a copy in hpx-eigen-frontend/src/domain/deadline.ts
 * for quick answers while typing; this one decides. Both run against the same deadline.cases.json.
 */
import { addWorkingDays, isWorkingDay, PlanningCalendar, subtractWorkingDays, toKey } from '../services/case-planning.dates';

/** Office days kept between the Proposed Date and the last office day before the Actual Date. A firm can raise them. */
export type Safety = { suggested: number; minimum: number };
export const DEFAULT_SAFETY: Safety = { suggested: 5, minimum: 3 };
/** Office days before the Proposed Date from which a component is Due soon. */
const SOON = 3;

export type DeadlineState = 'UNDATED' | 'NOT_DUE' | 'DUE_SOON' | 'PAST_PROPOSED' | 'PAST_ACTUAL';
/** What a page says about a component: what its dates say, until it is filed, completed or stopped. */
export type ComponentState = DeadlineState | 'FILED' | 'COMPLETED' | 'STOPPED';

const YEARS = 10;
export const dmy = (d: Date) => toKey(d).split('-').reverse().join('/');

/** Ask this before anything that counts days: a year like 9999 would be counted day by day. */
export function actualError(actual: Date, today: Date): string | null {
  const edge = (years: number) => Date.UTC(today.getUTCFullYear() + years, today.getUTCMonth(), today.getUTCDate());
  return actual.getTime() < edge(-YEARS) || actual.getTime() > edge(YEARS) ? 'Check the year of the Actual Date.' : null;
}

/** The last day the office is open on or before the Actual Date. */
export function lastOfficeDay(actual: Date, cal: PlanningCalendar): Date {
  return isWorkingDay(actual, cal) ? actual : subtractWorkingDays(actual, 1, cal);
}

export const latestProposed = (actual: Date, cal: PlanningCalendar, safety = DEFAULT_SAFETY) => subtractWorkingDays(lastOfficeDay(actual, cal), safety.minimum, cal);

/** "Completed late": the day it was filed counts, not the day of the check. */
export const filedLate = (filedOn: Date, actual: Date) => filedOn > actual;

export const dueSoonFrom = (proposed: Date, cal: PlanningCalendar) => subtractWorkingDays(proposed, SOON, cal);

export function deadlineState(actual: Date | null, proposed: Date | null, day: Date, cal: PlanningCalendar): DeadlineState {
  if (!actual) return 'UNDATED';
  if (day > actual) return 'PAST_ACTUAL';
  if (!proposed) return 'DUE_SOON';
  if (day > proposed) return 'PAST_PROPOSED';
  return day >= dueSoonFrom(proposed, cal) ? 'DUE_SOON' : 'NOT_DUE';
}

/** The safety days the firm suggests, fewer when time is short, null when not even the minimum fits. */
export function suggestProposed(actual: Date, today: Date, cal: PlanningCalendar, safety = DEFAULT_SAFETY): Date | null {
  const wished = subtractWorkingDays(lastOfficeDay(actual, cal), safety.suggested, cal);
  if (wished >= today) return wished;
  if (latestProposed(actual, cal, safety) < today) return null;
  return isWorkingDay(today, cal) ? today : addWorkingDays(today, 1, cal);
}

export function proposedError(proposed: Date, actual: Date, today: Date, cal: PlanningCalendar, safety = DEFAULT_SAFETY): string | null {
  if (proposed < today) return 'The Proposed Date is in the past.';
  if (proposed >= actual) return 'The Proposed Date must be before the Actual Date.';
  if (!isWorkingDay(proposed, cal)) return `The office is closed on ${dmy(proposed)}. Choose a working day.`;
  const latest = latestProposed(actual, cal, safety);
  return proposed > latest ? `Keep at least ${safety.minimum} safety days. The latest day you can choose is ${dmy(latest)}.` : null;
}
