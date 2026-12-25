/**
 * Sales lead follow-up — the single definition of a lead's follow-up date and its one writer.
 *
 * Lead.followUpDate is the lead's effective follow-up date (the Lead Info modal reads it). It exists
 * only while the lead is in FOLLOW_UP_REQUIRED_STAGES. Every write goes through setLeadFollowUp,
 * which locks the Lead row first (lock order everywhere: Lead row, then its activity rows).
 */
import { Prisma, LeadStage, LeadActivityType, LeadActivityState } from '@prisma/client';
import { ValidationError, ResourceNotFoundError } from '../types/exceptions';

/**
 * Business timezone for follow-up calendar days. ASSUMPTION: no tenant or user timezone exists in the
 * schema (WorkingCalendar.timezone is the Documentation SLA calendar's own, nullable, unused field).
 * ponytail: one timezone for every tenant; read a tenant setting here when one exists.
 */
export const BUSINESS_TZ = 'Asia/Kolkata';

// Stages that require a followUpDate to be set (re-exported by lead.service).
export const FOLLOW_UP_REQUIRED_STAGES = new Set<LeadStage>([
  LeadStage.INTERESTED,
  LeadStage.FOLLOW_UP,
  LeadStage.CALL_BACK_REQUESTED,
  LeadStage.CALL_NOT_RECEIVED,
]);

export const FOLLOW_UP_ACTIVITY_TYPES: LeadActivityType[] = [
  LeadActivityType.FOLLOW_UP_SCHEDULED,
  LeadActivityType.CALLBACK_SCHEDULED,
  LeadActivityType.CALL_NOT_RECEIVED_EVENT,
];

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** 'YYYY-MM-DD': the business-timezone calendar day of an instant. */
export function businessDay(d: Date): string {
  return dayFmt.format(d);
}

/**
 * Canonical stored instant for a follow-up date: UTC midnight of the input's business-timezone
 * calendar day. Same convention as existing date-only values, so `iso.split('T')[0]` readers stay right.
 */
export function normalizeFollowUpDate(input: string | Date): Date {
  const d = input instanceof Date ? input : new Date(input);
  if (isNaN(d.getTime())) throw new ValidationError('followUpDate must be a valid date.');
  return new Date(`${businessDay(d)}T00:00:00.000Z`);
}

const sameDay = (a: Date | null, b: Date | null) =>
  (a ? businessDay(a) : null) === (b ? businessDay(b) : null);

/** Activity type + subject for a follow-up task in a given stage. */
export function followUpActivityFor(stage: LeadStage): { type: LeadActivityType; subject: string } {
  if (stage === LeadStage.CALL_BACK_REQUESTED) return { type: LeadActivityType.CALLBACK_SCHEDULED, subject: 'Callback scheduled' };
  if (stage === LeadStage.CALL_NOT_RECEIVED) return { type: LeadActivityType.CALL_NOT_RECEIVED_EVENT, subject: 'Call not received — follow-up scheduled' };
  return { type: LeadActivityType.FOLLOW_UP_SCHEDULED, subject: 'Follow-up scheduled' };
}

/** Cancel the lead's open follow-up tasks (superseded). */
export function cancelOpenFollowUps(tx: Prisma.TransactionClient, tenantId: string, leadId: string) {
  return tx.leadActivity.updateMany({
    where: { leadId, tenantId, state: LeadActivityState.PENDING, type: { in: FOLLOW_UP_ACTIVITY_TYPES }, deletedAt: null },
    data: { state: LeadActivityState.CANCELLED },
  });
}

/** Lock the Lead row (FOR UPDATE) and read its follow-up state. 404 when absent/deleted/foreign. */
export async function lockLeadFollowUp(tx: Prisma.TransactionClient, tenantId: string, leadId: string) {
  const rows = await tx.$queryRaw<Array<{ stage: LeadStage; followUpDate: Date | null }>>`
    SELECT stage, "followUpDate" FROM "Lead"
    WHERE id = ${leadId}::uuid AND "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL
    FOR UPDATE`;
  if (!rows[0]) throw new ResourceNotFoundError();
  return rows[0];
}

/**
 * The only writer of Lead.followUpDate.
 * - `stage`: pass the lead's NEW stage when the caller changes it (else the locked row's stage is used).
 *   Outside FOLLOW_UP_REQUIRED_STAGES the date is forced to null.
 * - `date`: undefined = keep; null = clear; else normalized to the canonical instant.
 * - "Changed" = the business-timezone calendar day differs; the same day is never rewritten.
 * - Open follow-up tasks are cancelled when the day changes or the stage leaves the follow-up stages;
 *   `reschedule: true` (an explicit new follow-up being created by the caller) always cancels them on a
 *   follow-up-stage lead so the caller's new task is the only open one.
 */
export async function setLeadFollowUp(
  tx: Prisma.TransactionClient,
  tenantId: string,
  leadId: string,
  opts: { date?: string | Date | null; stage?: LeadStage; reschedule?: boolean },
): Promise<{ changed: boolean; stage: LeadStage; date: Date | null; previous: Date | null }> {
  const row = await lockLeadFollowUp(tx, tenantId, leadId);
  const stage = opts.stage ?? row.stage;
  const inFollowUpStage = FOLLOW_UP_REQUIRED_STAGES.has(stage);
  const next = !inFollowUpStage ? null
    : opts.date === undefined ? row.followUpDate
    : opts.date === null ? null
    : normalizeFollowUpDate(opts.date);

  const changed = !sameDay(next, row.followUpDate);
  if (changed) await tx.lead.update({ where: { id: leadId }, data: { followUpDate: next } });

  const stageExited = FOLLOW_UP_REQUIRED_STAGES.has(row.stage) && !inFollowUpStage;
  if (changed || stageExited || (opts.reschedule && inFollowUpStage)) {
    await cancelOpenFollowUps(tx, tenantId, leadId);
  }
  return { changed, stage, date: changed ? next : row.followUpDate, previous: row.followUpDate };
}

// ─── Buckets (the single definition used by Activities and by lead payloads) ──────────────────

export type FollowUpBucket = 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING';

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** Instant at which business-timezone calendar day `day` ('YYYY-MM-DD') starts.
 *  ponytail: offset sampled at UTC midnight of `day`; exact for DST-free zones like Asia/Kolkata. */
function dayStart(day: string): Date {
  const utcMidnight = new Date(`${day}T00:00:00.000Z`);
  const p = Object.fromEntries(partsFmt.formatToParts(utcMidnight).map(x => [x.type, x.value]));
  const offsetMs = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - utcMidnight.getTime();
  return new Date(utcMidnight.getTime() - offsetMs);
}

const QUARTER = 900_000;
let lastBounds: { quarter: number; todayStart: Date; tomorrowStart: Date } | undefined;

/** Today's bounds on the business-timezone calendar. Lists ask this for every row: it is worked out once a quarter of an hour, and no day starts inside one. */
export function dayBounds(now = new Date()) {
  const quarter = Math.floor(now.getTime() / QUARTER);
  if (lastBounds?.quarter !== quarter) {
    const today = businessDay(now);
    const tomorrow = new Date(Date.parse(`${today}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
    lastBounds = { quarter, todayStart: dayStart(today), tomorrowStart: dayStart(tomorrow) };
  }
  return { todayStart: lastBounds!.todayStart, tomorrowStart: lastBounds!.tomorrowStart };
}

/** Prisma date filter for a bucket — the same bounds bucketOf uses. */
export function bucketRange(bucket: FollowUpBucket, now = new Date()): Prisma.DateTimeFilter {
  const { todayStart, tomorrowStart } = dayBounds(now);
  if (bucket === 'OVERDUE') return { lt: todayStart };
  if (bucket === 'DUE_TODAY') return { gte: todayStart, lt: tomorrowStart };
  return { gte: tomorrowStart };
}

/** Bucket of an instant. */
export function bucketOf(d: Date, now = new Date()): FollowUpBucket {
  const { todayStart, tomorrowStart } = dayBounds(now);
  return d < todayStart ? 'OVERDUE' : d < tomorrowStart ? 'DUE_TODAY' : 'UPCOMING';
}

/** A lead's follow-up bucket. null without a date or outside the follow-up stages (legacy rows too). */
export function followUpBucket(
  lead: { followUpDate: Date | string | null; stage: LeadStage | string | null },
  now = new Date(),
): FollowUpBucket | null {
  if (!lead.followUpDate || !lead.stage || !FOLLOW_UP_REQUIRED_STAGES.has(lead.stage as LeadStage)) return null;
  return bucketOf(new Date(lead.followUpDate), now);
}

/** The lead-payload serializer for the follow-up flag: every endpoint that returns a lead uses it,
 *  so the Lead Info modal reads the same bucket the Activities tabs are built from. */
export function withFollowUp<T extends { followUpDate: Date | string | null; stage: LeadStage | string | null }>(
  lead: T, now = new Date(),
): T & { followUpBucket: FollowUpBucket | null } {
  return { ...lead, followUpBucket: followUpBucket(lead, now) };
}
