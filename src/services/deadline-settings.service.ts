import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import { CaseCalendarService, parseDateOnly, UserContext } from './case-calendar.service';
import { addCalendarDays, toKey } from './case-planning.dates';
import { keepStandIns, loadHolds, loadNames, loadStandIns, nobodyOn } from './component-holder.service';
import { today as indiaToday } from '../domain/billing';
import { dmy } from '../domain/deadline';
import { loadDeadlineRights } from '../utils/process-eligibility.helper';
import { BusinessRuleViolationError, ConflictError, ResourceNotFoundError, ValidationError } from '../types/exceptions';

/** What somebody must be able to do to stand behind the deadlines (the `standIns` of loadDeadlineRights), in words. */
const NEEDS: [string, string][] = [['doc:case:view-all', 'see every Documentation case'], ['process:case:view-all', 'see every Process case'], ['process:case:complete', 'complete a case']];
const PLACES = ['keeperId', 'deputyId', 'administratorId'] as const;
const CALLED = { keeperId: 'Keeper', deputyId: 'Deputy', administratorId: 'Administrator' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9a-f][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TX = { maxWait: 5000, timeout: 20000 };
const MAX_DAYS_AWAY = 366;
const wrong = (field: string, message: string) => new ValidationError(message, { [field]: message });
const day = (v: unknown, field: string) => { try { return parseDateOnly(typeof v === 'string' && v.length === 10 ? v : null); } catch { throw wrong(field, 'This is not a date.'); } };
type Body = Record<string, unknown>;
type Tx = Prisma.TransactionClient;

/** Settings, "Deadlines": the three people, office days, safety days, holidays and leave. Administrators only (the route). */
export class DeadlineSettingsService {
  private readonly audit: AuditService;
  private readonly calendar: CaseCalendarService;
  constructor(private readonly prisma: PrismaClient) { this.audit = new AuditService(prisma); this.calendar = new CaseCalendarService(prisma); }

  async read(ctx: UserContext, now = new Date()) {
    const { tenantId } = ctx, today = indiaToday(now);
    const [settings, calendar, years, leave, rights, standIns] = await Promise.all([
      this.prisma.tenantSettings.findUnique({ where: { tenantId } }),
      this.calendar.getCalendar(ctx),
      this.prisma.holidayYear.findMany({ where: { tenantId }, orderBy: { year: 'asc' } }),
      this.prisma.userAway.findMany({ where: { tenantId, to: { gte: today } }, orderBy: [{ from: 'asc' }, { id: 'asc' }] }),
      loadDeadlineRights(this.prisma, tenantId),
      loadStandIns(this.prisma, tenantId),
    ]);
    const [holds, staff] = await Promise.all([
      standIns ? loadHolds(this.prisma, tenantId, standIns, 'ALL', now) : [],
      this.prisma.user.findMany({ where: { tenantId, deletedAt: null, status: 'ACTIVE' }, select: { id: true } }),
    ]);
    const names = await loadNames(this.prisma, tenantId, [...staff.map(u => u.id), ...leave.map(l => l.userId), ...years.map(y => y.confirmedBy), ...PLACES.map(p => settings?.[p])]);
    const list = (ids: Iterable<string>) => [...ids].map(id => ({ id, name: names.get(id) ?? '' })).sort((a, b) => a.name.localeCompare(b.name));
    const thisYear = today.getUTCFullYear();
    const shown = new Set([thisYear, thisYear + 1, ...holds.flatMap(h => (h.actualDate && h.actualDate >= today ? [h.actualDate.getUTCFullYear()] : []))]);
    return {
      since: settings?.deadlinesSince ? toKey(settings.deadlinesSince) : null,
      today: toKey(today),
      open: holds.length,
      people: Object.fromEntries(PLACES.map(p => {
        const id = settings?.[p] ?? null;
        return [p, id && { id, name: names.get(id) ?? '', able: rights.standIns.has(id), holds: holds.filter(h => h.hold?.holderId === id).length }];
      })),
      candidates: list(rights.standIns),
      others: list(staff.map(u => u.id).filter(id => !rights.standIns.has(id))).map(p => ({ ...p, lacks: NEEDS.filter(([slug]) => !rights.held.get(p.id)?.includes(slug)).map(([, words]) => words) })),
      staff: list(staff.map(u => u.id)),
      workingWeekdays: calendar.workingWeekdays,
      safety: { suggested: settings?.suggestedSafetyDays ?? 5, minimum: settings?.minimumSafetyDays ?? 3 },
      holidays: calendar.holidays.map(h => ({ id: h.id, date: toKey(h.date), name: h.label })),
      years: [...shown].sort().map(year => { const y = years.find(x => x.year === year); return { year, confirmedBy: y ? names.get(y.confirmedBy) ?? '' : null, confirmedAt: y?.confirmedAt ?? null }; }),
      leave: leave.map(l => ({ id: l.id, userId: l.userId, name: names.get(l.userId) ?? '', from: toKey(l.from), to: toKey(l.to) })),
    };
  }

  /** One change, its line in the activity log and what it moves, in one save; answers with the new settings. */
  private async change(ctx: UserContext, event: string, now: Date, run: (tx: Tx) => Promise<{ payload: Prisma.InputJsonObject; before?: Record<string, unknown> }>) {
    const moved = await this.prisma.$transaction(async (tx) => {
      const done = await keepStandIns(tx, ctx.tenantId, async () => {
        const { payload, before } = await run(tx);
        await this.audit.appendInTx(tx, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorIp: ctx.actorIp, actorUserAgent: ctx.actorUserAgent,
          eventType: event, entityType: 'TenantSettings', entityId: ctx.tenantId, operation: 'UPDATE', payload, beforeState: before,
        });
      }, now);
      return done.moved;
    }, TX);
    return { ...(await this.read(ctx, now)), moved };
  }

  private async personOfFirm(tx: Tx, tenantId: string, id: unknown): Promise<string> {
    const found = typeof id === 'string' && UUID_RE.test(id) ? await tx.user.findFirst({ where: { id, tenantId, deletedAt: null }, select: { id: true } }) : null;
    if (!found) throw new ResourceNotFoundError();
    return found.id;
  }

  /** Only the places sent are changed, so a firm can name the three one at a time. null empties a place, while off. */
  people(ctx: UserContext, body: Body, now = new Date()) {
    return this.change(ctx, 'DEADLINE_PEOPLE_CHANGED', now, async (tx) => {
      const { standIns } = await loadDeadlineRights(tx, ctx.tenantId), fields: Record<string, string> = {};
      const was = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId }, select: { keeperId: true, deputyId: true, administratorId: true, deadlinesSince: true } });
      const data = { keeperId: was?.keeperId ?? null, deputyId: was?.deputyId ?? null, administratorId: was?.administratorId ?? null };
      const sent = PLACES.filter(place => body[place] !== undefined);
      if (!sent.length) throw new ValidationError('Choose a person.');
      for (const place of sent) {
        if (body[place] === null && !was?.deadlinesSince) { data[place] = null; continue; }
        if (body[place] === null) fields[place] = 'While deadlines are on, all three places need a person.';
        else {
          const id = await this.personOfFirm(tx, ctx.tenantId, body[place]);
          if (!standIns.has(id)) fields[place] = 'Choose somebody who sees every case in Documentation and in Process, and may complete a case.';
          data[place] = id;
        }
      }
      PLACES.forEach((place, i) => { if (data[place] && PLACES.slice(0, i).some(x => data[x] === data[place])) fields[place] = 'Choose three different people.'; });
      const first = PLACES.map(x => fields[x]).find(Boolean);
      if (first) throw new ValidationError(first, fields);
      await tx.tenantSettings.upsert({ where: { tenantId: ctx.tenantId }, create: { tenantId: ctx.tenantId, ...data }, update: data });
      return { payload: data, before: was ? { keeperId: was.keeperId, deputyId: was.deputyId, administratorId: was.administratorId } : undefined };
    });
  }

  /** Deadlines on for this firm, from today. There is no way back: it would be a way out past every open component. */
  switchOn(ctx: UserContext, now = new Date()) {
    return this.change(ctx, 'DEADLINES_SWITCHED_ON', now, async (tx) => {
      const { tenantId } = ctx, since = indiaToday(now);
      const was = await tx.tenantSettings.findUnique({ where: { tenantId }, select: { keeperId: true, deputyId: true, administratorId: true } });
      if (PLACES.some(p => !was?.[p])) throw new ValidationError('Name the Keeper, the Deputy and the Administrator first.');
      const { standIns } = await loadDeadlineRights(tx, tenantId), lost = PLACES.find(p => !standIns.has(was![p]!));
      if (lost) throw new ValidationError(`The ${CALLED[lost]} cannot see every case any more. Name another person first.`);
      if (!(await tx.tenantSettings.updateMany({ where: { tenantId, deadlinesSince: null }, data: { deadlinesSince: since } })).count) throw new ConflictError();
      const gap = nobodyOn((await loadStandIns(tx, tenantId))!, now);
      if (gap) throw new BusinessRuleViolationError(`On ${dmy(gap)} nobody would be left to hold the deadlines. Name another person first.`);
      await keepStandIns(tx, tenantId, async () => {}, now); // writes down who holds each open component from today
      return { payload: { since: toKey(since) } };
    });
  }

  safetyDays(ctx: UserContext, body: Body, now = new Date()) {
    const whole = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 3 && v <= 30;
    if (!whole(body.minimum)) throw wrong('minimum', 'Choose a whole number from 3 to 30.');
    if (!whole(body.suggested)) throw wrong('suggested', 'Choose a whole number from 3 to 30.');
    const [suggested, minimum] = [body.suggested as number, body.minimum as number];
    if (suggested < minimum) throw wrong('suggested', `Suggest at least the ${minimum} days that must stay.`);
    return this.change(ctx, 'DEADLINE_SAFETY_DAYS_CHANGED', now, async (tx) => {
      const was = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId }, select: { suggestedSafetyDays: true, minimumSafetyDays: true } });
      const data = { suggestedSafetyDays: suggested, minimumSafetyDays: minimum };
      await tx.tenantSettings.upsert({ where: { tenantId: ctx.tenantId }, create: { tenantId: ctx.tenantId, ...data }, update: data });
      return { payload: { suggested, minimum }, before: { suggested: was?.suggestedSafetyDays ?? 5, minimum: was?.minimumSafetyDays ?? 3 } };
    });
  }

  // Office days and holidays stay with the calendar the server already has: it writes the log and calls keepStandIns itself.
  async officeDays(ctx: UserContext, body: Body, now = new Date()) {
    const was = await this.calendar.getCalendar(ctx);
    const { moved } = await this.calendar.upsertCalendar(ctx, { workingWeekdays: body.workingWeekdays, timezone: was.timezone }, now);
    return { ...(await this.read(ctx, now)), moved };
  }

  async addHoliday(ctx: UserContext, body: Body, now = new Date()) {
    const on = day(body.date, 'date');
    if (on <= indiaToday(now)) throw wrong('date', 'Choose a day after today.');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) throw wrong('name', 'Give it a name of at most 80 characters.');
    const { moved } = await this.calendar.addHoliday(ctx, { date: toKey(on), label: name }, now);
    return { ...(await this.read(ctx, now)), moved };
  }

  async removeHoliday(ctx: UserContext, id: string, now = new Date()) {
    const h = await this.prisma.calendarHoliday.findFirst({ where: { id, tenantId: ctx.tenantId } });
    if (!h) throw new ResourceNotFoundError();
    if (h.date <= indiaToday(now)) throw wrong('date', 'This day has passed. Days were counted with it.');
    const { moved } = await this.calendar.removeHoliday(ctx, id, now);
    return { ...(await this.read(ctx, now)), moved };
  }

  confirmYear(ctx: UserContext, year: number, now = new Date()) {
    const thisYear = indiaToday(now).getUTCFullYear();
    if (!Number.isInteger(year) || year < thisYear || year > thisYear + 10) throw wrong('year', `Choose a year from ${thisYear} on.`);
    return this.change(ctx, 'DEADLINE_YEAR_CONFIRMED', now, async (tx) => {
      const made = await tx.holidayYear.createMany({ data: [{ tenantId: ctx.tenantId, year, confirmedBy: ctx.userId, confirmedAt: now }], skipDuplicates: true });
      if (!made.count) throw new ConflictError();
      const holidays = await tx.calendarHoliday.count({ where: { tenantId: ctx.tenantId, date: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) } } });
      return { payload: { year, holidays } };
    });
  }

  addLeave(ctx: UserContext, body: Body, now = new Date()) {
    const [from, to, today] = [day(body.from, 'from'), day(body.to, 'to'), indiaToday(now)];
    if (from < today) throw wrong('from', 'The first day is in the past.');
    if (to < from) throw wrong('to', 'The last day is before the first.');
    if (to.getTime() - from.getTime() >= MAX_DAYS_AWAY * 86_400_000) throw wrong('to', 'At most one year.');
    return this.change(ctx, 'LEAVE_ADDED', now, async (tx) => {
      const userId = await this.personOfFirm(tx, ctx.tenantId, body.userId);
      // Two at once for one person queue here: a firm with deadlines off has no settings lock.
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId}::uuid AND "tenantId" = ${ctx.tenantId}::uuid FOR NO KEY UPDATE`;
      const twice = await tx.userAway.findFirst({ where: { tenantId: ctx.tenantId, userId, from: { lte: to }, to: { gte: from } } });
      if (twice) throw wrong('from', `Already on leave from ${dmy(twice.from)} to ${dmy(twice.to)}.`);
      await tx.userAway.create({ data: { tenantId: ctx.tenantId, userId, from, to, setBy: ctx.userId } });
      return { payload: { userId, from: toKey(from), to: toKey(to) } };
    });
  }

  /** Away now: yesterday becomes the last day. Not begun: taken off the list. The activity log keeps both. */
  endLeave(ctx: UserContext, id: string, now = new Date()) {
    const today = indiaToday(now);
    return this.change(ctx, 'LEAVE_ENDED', now, async (tx) => {
      const leave = await tx.userAway.findFirst({ where: { id, tenantId: ctx.tenantId, to: { gte: today } } });
      if (!leave) throw new ResourceNotFoundError();
      if (leave.from < today) await tx.userAway.update({ where: { id }, data: { to: addCalendarDays(today, -1) } });
      else await tx.userAway.delete({ where: { id } });
      return { payload: { userId: leave.userId, from: toKey(leave.from), to: toKey(leave.to), endedOn: toKey(today) } };
    });
  }
}
