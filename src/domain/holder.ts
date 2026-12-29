/**
 * Who holds a component: the one person who has to act on it now. Pure rules, plan.md sections 4.2 to 4.6.
 * Nothing here reads a clock or the database. A page asks `advance` for the present and writes nothing; a save
 * stores what `advance` found first and then its own `act`. Days are UTC midnight, clock times are Indian.
 */
import { isWorkingDay, PlanningCalendar } from '../services/case-planning.dates';
import { deadlineState, dmy, dueSoonFrom, lastOfficeDay } from './deadline';

/** 0 the person who does the work, 1 the case owner, 2 Keeper, 3 Deputy, 4 Administrator. */
export type Place = 0 | 1 | 2 | 3 | 4;
export type HoldFacts = {
  actual: Date | null; proposed: Date | null;
  chain: [assignee: string | null, owner: string | null, keeper: string, deputy: string, administrator: string];
  givenOn: Date | null; notStarted: boolean; papersMissing: boolean; yearConfirmed: boolean;
  /** Active, with the right role for that place, and not on leave that day. */
  able: (userId: string, place: Place, day: Date) => boolean;
  /** A filing waits for its check: the Holder is then the checker, never who filed it. */
  filing: { by: string } | null;
  mayCheck: (userId: string) => boolean;
};
export type Hold = {
  holderId: string | null; answerBy: Date | null; answeredOn: Date | null; stepDay: Date | null;
  /** Next steps in a row by this Holder without a new paper, from Due soon on. */
  idle: number;
  /** Let an ask run out on this component; back once they act on it. */
  passedOver: string[];
  settledTo: Date;
};
export type HoldChange = { at: Date; from: string | null; to: string | null; why: 'GIVEN' | 'NO_ANSWER' | 'DAY' | 'THIRD_ANSWER' | 'ACT' };
export type HoldAct = { by: string; at: Date } & ({ kind: 'GIVE'; to: string } | { kind: 'STEP'; day: Date; newPaper: boolean } | { kind: 'ANSWER' } | { kind: 'FILE' });
type Settled = { hold: Hold; changes: HoldChange[] };

const HOUR = 3_600_000, DAY = 24 * HOUR;
const INDIA = 5.5 * HOUR; // no summer time
const MORNING = 9.5 * HOUR, KEEPER_UNTIL = 13 * HOUR, DEPUTY_UNTIL = 16 * HOUR;
const ALWAYS = [0, MORNING], LAST_DAYS = [0, MORNING, KEEPER_UNTIL, DEPUTY_UNTIL];
/** Nobody gets less time than this to answer. */
const LEAST = 2 * HOUR;
/** The same answer this many times without a new paper goes up one person. */
const PATIENCE = 3;

/*
 * Below, a day and a moment are plain numbers (milliseconds): a long list compares them hundreds of thousands
 * of times, and comparing Date objects made it five times slower.
 */
const dayOf = (at: number) => Math.floor((at + INDIA) / DAY) * DAY;
const clock = (day: number, ms: number) => day - INDIA + ms;
const ms = (d: Date | null) => (d ? d.getTime() : null);

export const indiaDay = (at: Date) => new Date(dayOf(at.getTime()));
export function indiaMoment(day: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(clock(day.getTime(), (h! * 60 + m!) * 60_000));
}

const known = new WeakMap<PlanningCalendar, Map<number, boolean>>();
/** The same answer as isWorkingDay, remembered: the lines of one list ask for the same days again and again. */
function officeDay(day: number, cal: PlanningCalendar): boolean {
  let days = known.get(cal);
  if (!days) known.set(cal, days = new Map());
  let open = days.get(day);
  if (open === undefined) days.set(day, open = isWorkingDay(new Date(day), cal));
  return open;
}
function walk(day: number, n: number, cal: PlanningCalendar): number {
  let d = day;
  for (let left = Math.abs(n); left; ) { d += Math.sign(n) * DAY; if (officeDay(d, cal)) left--; }
  return d;
}
/** Office days in (from, to]. */
function between(from: number, to: number, cal: PlanningCalendar): number {
  let n = 0;
  for (let d = from + DAY; d <= to; d += DAY) if (officeDay(d, cal)) n++;
  return n;
}

/** Every fixed day of one component, worked out once: walking the calendar for each day of three months is slow. */
function plan(f: HoldFacts, cal: PlanningCalendar) {
  const actual = ms(f.actual), proposed = ms(f.proposed), given = ms(f.givenOn);
  const last = f.actual && lastOfficeDay(f.actual, cal).getTime();
  const soon = f.proposed && dueSoonFrom(f.proposed, cal).getTime();
  const keeperFrom = last === null ? null : walk(last, -2, cal);
  let half: number | null = null;
  if (soon !== null && proposed !== null && given !== null && given < proposed && (f.notStarted || f.papersMissing)) {
    half = walk(given, Math.floor(between(given, proposed, cal) / 2), cal);
    if (half >= soon) half = null;
  }
  const missed = (day: number) => actual !== null && day > actual;
  /** From the last office day to the Actual Date, closed days too. */
  const lastDays = (day: number) => last !== null && day >= last && !missed(day);
  const place = (day: number): Place => {
    if (f.filing) return 1;
    if (actual === null) return 0;
    if (missed(day)) return 4;
    if (proposed === null || day >= keeperFrom! || !f.yearConfirmed) return 2;
    return day > proposed ? 1 : 0;
  };
  return {
    lastDays, place,
    early: (day: number) => actual === null || (soon !== null && day < soon),
    open: (day: number) => officeDay(day, cal) || (last !== null && day > last),
    /** When an ask of that hour must be answered; null when none falls there. */
    asked: (day: number, hour: number, stepDay: number | null): number | null => {
      if (lastDays(day)) return clock(day, hour === MORNING ? KEEPER_UNTIL : hour === KEEPER_UNTIL ? DEPUTY_UNTIL : DAY);
      if (missed(day)) return clock(day, DAY);
      const daily = !!f.filing || actual === null || proposed === null || day > proposed || day >= keeperFrom!;
      return (daily || day === soon || day === half || day === stepDay) && officeDay(day, cal) ? clock(day, DAY) : null;
    },
  };
}
type Plan = ReturnType<typeof plan>;

function pick(f: HoldFacts, p: Plan, passedOver: string[], day: number): string | null {
  const on = new Date(day);
  const there = (i: number) => { const who = f.chain[i]; return who && f.able(who, i as Place, on) ? who : null; };
  const can = (i: number) => { const who = there(i); return who && f.filing && (who === f.filing.by || !f.mayCheck(who)) ? null : who; };
  for (let i: number = p.place(day); i <= 4; i++) {
    const who = can(i);
    // Before Due soon silence never goes above the Keeper: far-off dates must not flood the Administrator.
    if (who && (!passedOver.includes(who) || (i === 2 && p.early(day)))) return who;
  }
  // Only who filed it is left: they hold it, because somebody must, and still cannot check it.
  return can(4) ?? can(3) ?? can(2) ?? there(4) ?? there(3) ?? there(2);
}

/** The end of the day for somebody who begins to hold it at `at`; 13:00 or 16:00 on the last days; never less than 2 hours. */
function newHolderAnswers(p: Plan, at: number): number {
  for (let day = dayOf(at); ; day += DAY) {
    if (!p.open(day)) continue;
    const end = (p.lastDays(day) ? [KEEPER_UNTIL, DEPUTY_UNTIL, DAY] : [DAY]).map(e => clock(day, e)).find(e => e - at >= LEAST);
    if (end) return end;
  }
}

/** The end of the next office day, or of the last one before the last days if that comes first; never before today. */
function checkUntil(f: HoldFacts, p: Plan, at: number, cal: PlanningCalendar): number {
  const today = dayOf(at), next = walk(today, 1, cal);
  const due = f.actual ? Math.min(next, walk(lastOfficeDay(f.actual, cal).getTime(), -1, cal)) : next;
  return due > today ? clock(due, DAY) : newHolderAnswers(p, at);
}
export const checkBy = (f: HoldFacts, at: Date, cal: PlanningCalendar) => new Date(checkUntil(f, plan(f, cal), at.getTime(), cal));

/** Who would check it, or agree to a stop, if `by` filed or asked now; null when nobody else can. */
export function secondPerson(f: HoldFacts, passedOver: string[], by: string, now: Date, cal: PlanningCalendar): string | null {
  const then = { ...f, filing: { by } }, who = pick(then, plan(then, cal), passedOver.filter(x => x !== by), dayOf(now.getTime()));
  return who && who !== by && f.mayCheck(who) ? who : null;
}

function repickInto(f: HoldFacts, p: Plan, h: Hold, at: number, why: HoldChange['why'], changes: HoldChange[]) {
  const to = pick(f, p, h.passedOver, dayOf(at));
  if (to === h.holderId) return;
  changes.push({ at: new Date(at), from: h.holderId, to, why });
  Object.assign(h, { holderId: to, idle: 0, answerBy: to && new Date(newHolderAnswers(p, at)) });
}

/** A person just given the work has until the end of the next office day. */
function askAssignee(f: HoldFacts, p: Plan, h: Hold, at: number) {
  let day = dayOf(at);
  if (p.place(day) !== 0 || h.holderId !== f.chain[0]) return;
  while (!p.open(day)) day += DAY;
  h.answerBy = new Date(newHolderAnswers(p, clock(day, DAY)));
}

/** The first Holder of a component nobody has touched since it was given, or since the firm switched deadlines on. */
export function begin(f: HoldFacts, at: Date, cal: PlanningCalendar): Settled {
  const p = plan(f, cal), changes: HoldChange[] = [];
  const hold: Hold = { holderId: null, answerBy: null, answeredOn: null, stepDay: null, idle: 0, passedOver: [], settledTo: at };
  repickInto(f, p, hold, at.getTime(), f.chain[0] ? 'GIVEN' : 'DAY', changes);
  askAssignee(f, p, hold, at.getTime());
  return { hold, changes };
}

/** Everything that happened by itself since `h.settledTo`: answers that ran out, days that came. */
export function advance(f: HoldFacts, h: Hold, now: Date, cal: PlanningCalendar): Settled {
  const p = plan(f, cal), changes: HoldChange[] = [], hold: Hold = { ...h, passedOver: [...h.passedOver] };
  const from = h.settledTo.getTime(), to = now.getTime(), stepDay = ms(h.stepDay), answeredOn = ms(h.answeredOn);
  for (let day = dayOf(from); clock(day, 0) <= to; day += DAY) {
    const open = p.open(day);
    for (const hour of p.lastDays(day) ? LAST_DAYS : ALWAYS) {
      const at = clock(day, hour);
      if (at <= from || at > to) continue;
      const ranOut = !!hold.answerBy && hold.answerBy.getTime() <= at;
      if (ranOut) {
        if (hold.holderId && !hold.passedOver.includes(hold.holderId)) hold.passedOver.push(hold.holderId);
        hold.answerBy = null;
      }
      if (open && (hour === 0 || ranOut)) {
        const spared = hold.passedOver.filter(x => x !== hold.holderId);
        const silent = spared.length < hold.passedOver.length && pick(f, p, spared, day) === hold.holderId;
        repickInto(f, p, hold, at, silent ? 'NO_ANSWER' : 'DAY', changes);
      }
      if (hour === 0 || (hour === MORNING && answeredOn === day)) continue;
      const end = p.asked(day, hour, stepDay);
      if (end && (!hold.answerBy || end < hold.answerBy.getTime())) hold.answerBy = new Date(end);
    }
  }
  if (now > hold.settledTo) hold.settledTo = now;
  return { hold, changes };
}

/** The people or the calendar changed: whoever should hold it now does, also on a closed day. */
export function repick(f: HoldFacts, h: Hold, at: Date, cal: PlanningCalendar): Settled {
  const changes: HoldChange[] = [], hold = { ...h };
  repickInto(f, plan(f, cal), hold, at.getTime(), 'DAY', changes);
  return { hold, changes };
}

/** Somebody did something. `h` is settled up to `a.at`; `f` already has what the act changed. */
export function act(f: HoldFacts, h: Hold, a: HoldAct, cal: PlanningCalendar): Settled {
  const p = plan(f, cal), changes: HoldChange[] = [], day = dayOf(a.at.getTime());
  const back = [a.by, ...(a.kind === 'GIVE' ? [a.to] : [])];
  const hold: Hold = { ...h, passedOver: h.passedOver.filter(x => !back.includes(x)), answerBy: null, answeredOn: new Date(day), settledTo: a.at };
  let why: HoldChange['why'] = 'ACT';
  if (a.kind === 'GIVE' || a.kind === 'FILE') Object.assign(hold, { idle: 0, stepDay: null });
  if (a.kind === 'STEP') {
    hold.stepDay = a.day;
    if (!p.early(day)) hold.idle = a.newPaper ? 1 : hold.idle + 1;
    if (hold.idle >= PATIENCE && hold.holderId) {
      hold.idle = 0;
      hold.passedOver.push(hold.holderId);
      why = 'THIRD_ANSWER';
    }
  }
  repickInto(f, p, hold, a.at.getTime(), a.kind === 'GIVE' ? 'GIVEN' : why, changes);
  if (a.kind === 'STEP' && hold.holderId === a.by && h.holderId !== a.by && !p.early(day)) hold.idle = 1; // the step that brought them in is their first
  if (a.kind === 'GIVE' && a.by !== a.to && hold.holderId === a.to) {
    if (p.place(day) === 0) hold.answeredOn = null;
    askAssignee(f, p, hold, a.at.getTime());
  }
  if (a.kind === 'FILE') hold.answerBy = new Date(checkUntil(f, p, a.at.getTime(), cal)); // also when the checker held it already
  if (hold.holderId === a.by) hold.answerBy = null; // who just acted is not asked
  return { hold, changes };
}

export function stepError(day: Date, f: Pick<HoldFacts, 'actual' | 'proposed'>, today: Date, cal: PlanningCalendar): string | null {
  if (day < today) return 'This day is in the past.';
  if (day.getTime() === today.getTime()) return null;
  if (!isWorkingDay(day, cal)) return `The office is closed on ${dmy(day)}. Choose a working day.`;
  if (deadlineState(f.actual, f.proposed, today, cal) === 'NOT_DUE') {
    const soon = dueSoonFrom(f.proposed!, cal);
    return day > soon ? `Choose a day up to ${dmy(soon)}, when it becomes Due soon.` : null;
  }
  return day.getTime() > walk(today.getTime(), 1, cal) ? 'Choose today or the next office day.' : null;
}

/** The case owner until the end of the next office day, then one person higher each office day. Never who asked. */
export function requestAnswerer(f: HoldFacts, askedBy: string, askedAt: Date, now: Date, cal: PlanningCalendar): string {
  return answerer(f, askedBy, askedAt, now, cal) ?? f.chain[4];
}
/** The same for a request to stop: only people who may check; null when nobody else is left. */
export function stopAnswerer(f: HoldFacts, askedBy: string, askedAt: Date, now: Date, cal: PlanningCalendar): string | null {
  return answerer({ ...f, able: (who, place, day) => f.mayCheck(who) && f.able(who, place, day) }, askedBy, askedAt, now, cal);
}
function answerer(f: HoldFacts, askedBy: string, askedAt: Date, now: Date, cal: PlanningCalendar): string | null {
  const today = dayOf(now.getTime()), able = ([1, 2, 3, 4] as Place[]).filter(i => { const who = f.chain[i]; return who && who !== askedBy && f.able(who, i, new Date(today)); });
  const early = able.filter(i => i <= 2);
  const places = plan(f, cal).early(today) && early.length ? early : able;
  const lastDay = walk(dayOf(askedAt.getTime()), 1, cal);
  const steps = today <= lastDay ? 0 : 1 + between(lastDay, today - DAY, cal);
  const people = [...new Set(places.map(i => f.chain[i]!))];
  return people[Math.min(steps, people.length - 1)] ?? null;
}

/** The daily list belongs to the Keeper; from 13:00 also to the Deputy, from 16:00 also to the Administrator. Whoever is away gives way at once. */
export function mayClose(now: Date, trio: [keeper: string, deputy: string, administrator: string], able: HoldFacts['able']): string[] {
  const day = indiaDay(now), hour = now.getTime() - clock(day.getTime(), 0);
  const here = trio.map((who, i) => (able(who, (i + 2) as Place, day) ? who : null));
  const places = hour >= DEPUTY_UNTIL ? 3 : hour >= KEEPER_UNTIL ? 2 : 1;
  const allowed = here.slice(0, places).filter((x): x is string => !!x);
  return allowed.length ? allowed : here.filter((x): x is string => !!x).slice(0, 1);
}

export function firstDayWithNobody(trio: string[], able: HoldFacts['able'], days: Date[]): Date | null {
  return days.find(day => !trio.some((who, i) => able(who, (i + 2) as Place, day))) ?? null;
}
