import {
  act, advance, begin, firstDayWithNobody, Hold, HoldChange, HoldFacts, indiaMoment, mayClose, requestAnswerer, secondPerson, stepError, stopAnswerer,
} from '../../src/domain/holder';
import { addCalendarDays, PlanningCalendar, subtractWorkingDays, toKey } from '../../src/services/case-planning.dates';
import { deadlineState, lastOfficeDay } from '../../src/domain/deadline';
import table from './holder.cases.json';
import filed from './filing.cases.json';
import dates from './deadline.cases.json';

type Leave = [string, string, string][];
type Facts = { actual: string | null; proposed: string | null; assignee: string | null; owner: string | null; yearConfirmed: boolean; leave: Leave };
type Act = [at: string, kind: string, by?: string, arg?: string, paper?: string];

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const moment = (s: string) => indiaMoment(day(s.slice(0, 10)), s.slice(11));
const indian = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
const say = (c: HoldChange) => `${indian(c.at)} ${c.to}`;
const calendar = (closed: string[] = []): PlanningCalendar => ({ workingWeekdays: table.calendar.workingWeekdays, holidays: new Set([...table.calendar.holidays, ...closed]) });
const cal = calendar();

function factsOf(over: Partial<Facts> = {}): HoldFacts {
  const f = { ...(table.facts as unknown as Facts), ...over };
  return {
    actual: f.actual ? day(f.actual) : null, proposed: f.proposed ? day(f.proposed) : null,
    chain: [f.assignee, f.owner, 'anand', 'sunita', 'kavita'], givenOn: day('2027-01-04'), notStarted: true, papersMissing: true, yearConfirmed: f.yearConfirmed,
    filing: null, mayCheck: () => true,
    able: (who, _place, on) => !f.leave.some(([p, from, to]) => p === who && on >= day(from) && on <= day(to)),
  };
}

/** Plays the acts and returns every change of Holder. `every` settles that often in between, as pages and saves do. */
function play(facts: HoldFacts, acts: Act[], until: string, c = cal, every?: number): { changes: string[]; hold: Hold; checker: [string | null, string | null] | null } {
  let f = facts, hold: Hold | null = null, checker: [string | null, string | null] | null = null;
  const all: HoldChange[] = [];
  const keep = (r: { hold: Hold; changes: HoldChange[] }) => { hold = r.hold; all.push(...r.changes); };
  const to = (now: Date) => {
    if (every) for (let t = hold!.settledTo.getTime() + every; t < now.getTime(); t += every) keep(advance(f, hold!, new Date(t), c));
    keep(advance(f, hold!, now, c));
  };
  for (const [m, kind, by, arg, paper] of acts) {
    const at = moment(m);
    if (hold) to(at);
    if (kind === 'GIVE') f = { ...f, chain: [arg!, f.chain[1], f.chain[2], f.chain[3], f.chain[4]], givenOn: day(m.slice(0, 10)) };
    if (!hold) { keep(begin(f, at, c)); if (kind === 'START') continue; if (kind === 'GIVE') continue; }
    if (kind === 'FILE') {
      f = { ...f, filing: { by: by! } };
      keep(act(f, hold!, { kind, by: by!, at }, c));
      checker = [hold!.holderId, hold!.answerBy && indian(hold!.answerBy)];
    } else if (kind === 'BACK') { f = { ...f, filing: null }; keep(act(f, hold!, { kind: 'GIVE', by: by!, at, to: f.chain[0]! }, c)); }
    else if (kind === 'GIVE') keep(act(f, hold!, { kind, by: by!, at, to: arg! }, c));
    else if (kind === 'STEP') keep(act(f, hold!, { kind, by: by!, at, day: day(arg!), newPaper: paper === 'paper' }, c));
    else keep(act(f, hold!, { kind: 'ANSWER', by: by!, at }, c));
  }
  to(indiaMoment(day(until), '23:00'));
  return { changes: all.map(say), hold: hold!, checker };
}
const rows = table.cases.map(c => [c.name, c] as const);

describe('who holds a component', () => {
  it.each(rows)('%s', (_name, c) => {
    expect(play(factsOf((c.facts ?? {}) as Partial<Facts>), c.acts as Act[], c.until, calendar('closed' in c ? c.closed : [])).changes).toEqual(c.holders);
  });

  it.each(rows)('%s: settled every 3 hours, the same', (_name, c) => {
    expect(play(factsOf((c.facts ?? {}) as Partial<Facts>), c.acts as Act[], c.until, calendar('closed' in c ? c.closed : []), 3 * 3_600_000).changes).toEqual(c.holders);
  });

  it('says why: given, no answer, the day', () => {
    const f = factsOf({ leave: [['meera', '2027-01-06', '2027-01-08']] }), first = begin(f, moment('2027-01-04 10:00'), cal);
    expect(first.changes[0]).toMatchObject({ from: null, to: 'ravi', why: 'GIVEN' });
    const { changes } = advance(f, first.hold, moment('2027-01-18 12:00'), cal);
    expect(changes.map(c => [say(c), c.from, c.why])).toEqual([['2027-01-06 00:00 anand', 'ravi', 'NO_ANSWER'], ['2027-01-11 00:00 meera', 'anand', 'DAY'], ['2027-01-12 00:00 anand', 'meera', 'NO_ANSWER'], ['2027-01-18 00:00 sunita', 'anand', 'NO_ANSWER']]);
  });

  it('00:10 in India is the new day', () => {
    const f = factsOf(), { hold } = begin(f, moment('2027-01-04 10:00'), cal);
    expect(advance(f, hold, new Date('2027-01-05T18:20:00Z'), cal).hold.holderId).toBe('ravi');
    expect(advance(f, hold, new Date('2027-01-05T18:40:00Z'), cal).hold.holderId).toBe('meera');
  });

  it('somebody who answers late holds it again', () => {
    const f = factsOf(), silent = advance(f, begin(f, moment('2027-01-04 10:00'), cal).hold, moment('2027-01-07 12:00'), cal).hold;
    const back = act(f, silent, { kind: 'ANSWER', by: 'ravi', at: moment('2027-01-07 12:00') }, cal);
    expect(back.hold).toMatchObject({ holderId: 'ravi', answerBy: null });
    expect(back.hold.passedOver).not.toContain('ravi');
  });

  it('a Holder every day, whatever happens', () => {
    let seed = 7;
    const r = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const who = ['ravi', 'meera', 'anand', 'sunita', 'kavita'], on = (n: number) => toKey(addCalendarDays(day('2027-01-04'), n));
    for (let i = 0; i < 500; i++) {
      const last = 3 + r(40), leave: Leave = who.slice(0, 4).filter(() => r(4) === 0).map(p => { const from = r(30); return [p, on(from), on(from + r(10))]; });
      const near = subtractWorkingDays(lastOfficeDay(day(on(last)), cal), 3 + r(4), cal);
      const f = factsOf({ actual: r(12) ? on(last) : null, proposed: near > day('2027-01-04') ? toKey(near) : null, owner: who[r(5)]!, leave, yearConfirmed: r(5) > 0 });
      const acts: Act[] = [['2027-01-04 08:00', 'GIVE', 'x', who[r(5)]]];
      const later = Array.from({ length: r(6) }, (): Act => [`${on(1 + r(last + 2))} ${['11:00', '14:30', '17:00'][r(3)]}`, 'STEP', who[r(5)], on(last)]);
      const { changes, hold } = play(f, [...acts, ...later.sort((a, b) => a[0].localeCompare(b[0]))], on(last + 5));
      expect(hold.holderId).not.toBeNull();
      expect(changes.some(c => c.endsWith('null'))).toBe(false);
    }
  });

  it('400 components, unseen for 90 days, take less than 200 ms', () => {
    const fresh = calendar(), f = factsOf({ actual: '2027-04-30', proposed: '2027-04-23' }), { hold } = begin(f, moment('2027-01-04 10:00'), fresh);
    const once = () => { const t = performance.now(); for (let i = 0; i < 400; i++) advance(f, hold, moment('2027-04-04 10:00'), fresh); return performance.now() - t; };
    expect(Math.min(once(), once(), once())).toBeLessThan(200); // the best of three: another program may be busy
  });
});

describe('a next step', () => {
  it.each([
    ['2027-01-22', '2027-01-22', null], ['2027-01-22', '2027-01-25', null], ['2027-01-22', '2027-01-27', 'Choose today or the next office day.'],
    ['2027-01-04', '2027-01-18', null], ['2027-01-04', '2027-01-19', 'Choose a day up to 18/01/2027, when it becomes Due soon.'],
    ['2027-01-04', '2027-01-14', 'The office is closed on 14/01/2027. Choose a working day.'], ['2027-01-05', '2027-01-04', 'This day is in the past.'],
    ['2027-01-23', '2027-01-23', null],
  ])('on %s, for %s: %s', (today, on, expected) => expect(stepError(day(on), factsOf(), day(today), cal)).toBe(expected));
  it('undated: today or the next office day', () => {
    expect(stepError(day('2027-01-06'), factsOf({ actual: null, proposed: null }), day('2027-01-04'), cal)).toBe('Choose today or the next office day.');
  });
});

describe('who answers a request for more days', () => {
  const asked = moment('2027-01-05 11:00');
  it.each([['2027-01-05 12:00', 'meera'], ['2027-01-06 23:59', 'meera'], ['2027-01-07 00:00', 'anand'], ['2027-01-11 10:00', 'anand']])('at %s: %s', (now, who) => {
    expect(requestAnswerer(factsOf(), 'ravi', asked, moment(now), cal)).toBe(who);
  });
  it('from Due soon on it goes above the Keeper', () => expect(requestAnswerer(factsOf(), 'ravi', asked, moment('2027-01-18 10:00'), cal)).toBe('kavita'));
  it('never the person who asked', () => expect(requestAnswerer(factsOf({ assignee: 'meera' }), 'meera', asked, moment('2027-01-05 12:00'), cal)).toBe('anand'));
});

describe('who checks a filing', () => {
  const rowsF = filed.cases.map(c => [c.name, c] as const);
  const facts = (c: (typeof filed.cases)[number]): HoldFacts =>
    ({ ...factsOf(('facts' in c ? c.facts : {}) as Partial<Facts>), notStarted: false, papersMissing: false, mayCheck: who => !('mayNotCheck' in c && c.mayNotCheck!.includes(who)) });

  it.each(rowsF)('%s', (_name, c) => {
    const { changes, checker } = play(facts(c), c.acts as Act[], c.until);
    expect({ changes, checker }).toEqual({ changes: c.holders, checker: c.checker });
  });

  it.each(rowsF)('%s: settled every 3 hours, the same', (_name, c) => {
    expect(play(facts(c), c.acts as Act[], c.until, cal, 3 * 3_600_000).changes).toEqual(c.holders);
  });

  it('filed at 23:50 in India counts as that day', () => {
    expect(play(factsOf(), [['2027-01-25 10:00', 'GIVE', 'meera', 'ravi'], ['2027-01-25 23:50', 'FILE', 'ravi']], '2027-01-25').checker).toEqual(['meera', '2027-01-28 00:00']);
  });

  it('never the filer, whatever happens, unless nobody else is there', () => {
    let seed = 11;
    const r = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const who = ['ravi', 'meera', 'anand', 'sunita', 'kavita'], on = (n: number) => toKey(addCalendarDays(day('2027-01-04'), n));
    for (let i = 0; i < 500; i++) {
      const filer = who[r(5)]!, others = ['anand', 'sunita', 'kavita'].filter(p => p !== filer);
      // One of the three who did not file it is always there.
      const here = others[r(others.length)]!, leave: Leave = who.filter(p => p !== here && r(3) === 0).map(p => { const from = r(30); return [p, on(from), on(from + r(20))]; });
      const start = r(30), { changes, hold } = play(factsOf({ leave, owner: who[r(5)]! }), [[`${on(start)} 09:00`, 'GIVE', 'x', who[r(5)]], [`${on(start)} 12:00`, 'FILE', filer]], on(start + 15));
      const since = changes.filter(c => c.slice(0, 16) >= `${on(start)} 12:00`).map(c => c.slice(17));
      expect(since).not.toContain(filer);
      expect(hold.holderId).not.toBe(filer);
    }
  });

  it('names the second person before anything is saved: the first who is there, not silent, and may check', () => {
    const at = moment('2027-01-05 11:00');
    expect(secondPerson(factsOf(), [], 'ravi', at, cal)).toBe('meera');
    expect(secondPerson(factsOf(), [], 'meera', at, cal)).toBe('anand');
    expect(secondPerson(factsOf(), ['meera'], 'ravi', at, cal)).toBe('anand');
    expect(secondPerson({ ...factsOf(), mayCheck: who => who === 'kavita' }, [], 'kavita', at, cal)).toBeNull();
  });
});

describe('who answers a request to stop', () => {
  const asked = moment('2027-01-05 11:00');
  it.each([['2027-01-06 23:59', 'meera'], ['2027-01-07 00:00', 'anand'], ['2027-01-18 10:00', 'kavita']])('at %s: %s', (now, who) => {
    expect(stopAnswerer(factsOf(), 'ravi', asked, moment(now), cal)).toBe(who);
  });
  it('never who asked, never somebody who may not check, null when nobody is left', () => {
    const now = moment('2027-01-05 12:00');
    expect(stopAnswerer(factsOf(), 'meera', asked, now, cal)).toBe('anand');
    expect(stopAnswerer({ ...factsOf(), mayCheck: who => who !== 'meera' }, 'ravi', asked, now, cal)).toBe('anand');
    expect(stopAnswerer({ ...factsOf(), mayCheck: who => who === 'anand' }, 'anand', asked, now, cal)).toBeNull();
  });
});

describe('who may close the daily list', () => {
  const at = (hhmm: string, leave: Leave = []) => mayClose(moment(`2027-01-18 ${hhmm}`), ['anand', 'sunita', 'kavita'], factsOf({ leave }).able);
  const away = (who: string): Leave[number] => [who, '2027-01-18', '2027-01-18'];
  it.each([['00:10', ['anand']], ['12:59', ['anand']], ['13:00', ['anand', 'sunita']], ['15:59', ['anand', 'sunita']], ['16:00', ['anand', 'sunita', 'kavita']]])('at %s: %j', (hhmm, who) => expect(at(hhmm)).toEqual(who));
  it('Keeper away: the Deputy from the morning; both away: the Administrator', () => {
    expect(at('09:00', [away('anand')])).toEqual(['sunita']);
    expect(at('09:00', [away('anand'), away('sunita')])).toEqual(['kavita']);
    expect(at('13:00', [away('sunita')])).toEqual(['anand']);
  });
});

it('names the first day on which all three are away', () => {
  const able = factsOf({ leave: [['anand', '2027-01-11', '2027-01-20'], ['sunita', '2027-01-12', '2027-01-13'], ['kavita', '2027-01-13', '2027-01-30']] }).able;
  const days = Array.from({ length: 30 }, (_, i) => addCalendarDays(day('2027-01-04'), i));
  expect(firstDayWithNobody(['anand', 'sunita', 'kavita'], able, days)).toEqual(day('2027-01-13'));
  expect(firstDayWithNobody(['anand', 'sunita', 'kavita'], able, days.slice(0, 9))).toBeNull();
});

it.each(dates.state as [string | null, string | null, string][])('Actual %s, Proposed %s on 18/01/2027: %s', (actual, proposed, expected) => {
  expect(deadlineState(actual && day(actual) as never, proposed && day(proposed) as never, day('2027-01-18'), { workingWeekdays: dates.calendar.workingWeekdays, holidays: new Set(dates.calendar.holidays) })).toBe(expected);
});
