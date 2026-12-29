/** Settings, "Deadlines": three people, leave, office days, holidays; and nobody can leave the deadlines to nobody. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { today as indiaToday } from '../../src/domain/billing';
import { caseOwnerWhere, componentAssigneeWhere, holdsPermissionWhere, loadDeadlineRights } from '../../src/utils/process-eligibility.helper';
import { assignUrl, call, EXEC_PERMS, MANAGER_PERMS, mkUser, post, prisma, seedWorld, STAND_IN_PERMS, startServer, stopServer, uid } from '../helpers/process-world';

const today = indiaToday(), year = today.getUTCFullYear();
const inDays = (n: number) => toKey(addCalendarDays(today, n));
const dmy = (s: string) => s.split('-').reverse().join('/');
type W = Awaited<ReturnType<typeof world>>;
type User = Awaited<ReturnType<typeof mkUser>>;

async function world(on = true) {
  const w = await seedWorld(on ? { deadlinesSince: today } : {});
  await prisma.tenantSettings.upsert({ where: { tenantId: w.tenantId }, create: { tenantId: w.tenantId, caseOperationsEngineEnabled: true }, update: { caseOperationsEngineEnabled: true } });
  await prisma.docCase.update({ where: { id: w.caseId }, data: { processAssignedTo: null } }); // so the Keeper holds what nobody was given
  return { ...w, boss: await mkUser(w.tenantId, ['role:manage', 'user:manage', 'user:view', 'case-calendar:manage', 'case-timeline:view']) };
}
beforeAll(startServer, 60_000);
afterAll(stopServer, 60_000);

const at = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, w: W, body?: unknown, who: User = w.boss) => call(method, `/settings/deadlines${path}`, who.token, body);
const read = async (w: W) => (await at('GET', '', w)).body.data;
const leave = (w: W, who: User, from: number, to: number) => at('POST', '/leave', w, { userId: who.user.id, from: inDays(from), to: inDays(to) });
const log = (w: W, eventType: string) => prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType }, orderBy: { createdAt: 'asc' } });
const settings = (w: W) => prisma.tenantSettings.findUniqueOrThrow({ where: { tenantId: w.tenantId } });

describe('who may come in', () => {
  it('403 for everybody without role:manage, also for the Keeper', async () => {
    const w = await world();
    for (const who of [w.manager, w.execA, w.keeper]) {
      for (const [m, p] of [['GET', ''], ['PUT', '/people'], ['PUT', '/office-days'], ['PUT', '/safety-days'], ['POST', '/holidays'], ['DELETE', `/holidays/${uid()}`], ['POST', '/on'], ['POST', `/years/${year}/confirm`], ['POST', '/leave'], ['POST', `/leave/${uid()}/end`]] as const) {
        expect([m, p, (await at(m, p, w, {}, who)).status]).toEqual([m, p, 403]);
      }
    }
  });
  it('404 for a person, a holiday or a leave of another firm, and nothing changes there', async () => {
    const [w, b] = [await world(), await world()];
    const theirs = (await leave(b, b.execA, 3, 4)).body.data.leave[0], holiday = (await at('POST', '/holidays', b, { date: inDays(5), name: 'Theirs' })).body.data.holidays[0];
    expect((await at('PUT', '/people', w, { keeperId: b.keeper.user.id, deputyId: w.deputy.user.id, administratorId: w.administrator.user.id })).status).toBe(404);
    expect((await leave(w, b.execA, 3, 4)).status).toBe(404);
    expect((await at('POST', `/leave/${theirs.id}/end`, w)).status).toBe(404);
    expect((await at('DELETE', `/holidays/${holiday.id}`, w)).status).toBe(404);
    expect(await read(b)).toMatchObject({ leave: [{ id: theirs.id }], holidays: [{ id: holiday.id }] });
  });
});

describe('switching deadlines on', () => {
  const named = (w: W) => ({ keeperId: w.keeper.user.id, deputyId: w.deputy.user.id, administratorId: w.administrator.user.id });
  const off = async () => { // seedWorld names nobody while off
    const w = await world(false), stand = () => mkUser(w.tenantId, STAND_IN_PERMS);
    const [keeper, deputy, administrator] = [await stand(), await stand(), await stand()];
    return { ...w, keeper, deputy, administrator };
  };

  it('on from today: everybody open gets a Holder, the log says who did it, the other firm stays off', async () => {
    const [w, other] = [await off(), await off()];
    await at('PUT', '/people', w, named(w));
    const r = await at('POST', '/on', w);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ since: inDays(0), open: expect.any(Number) });
    expect(r.body.data.open).toBeGreaterThan(0);
    expect(await prisma.componentHold.count({ where: { tenantId: w.tenantId } })).toBe(r.body.data.open);
    expect((await log(w, 'DEADLINES_SWITCHED_ON'))[0]).toMatchObject({ actorUserId: w.boss.user.id });
    expect((await read(other)).since).toBeNull();
  });

  it('from nothing: the three are named one at a time, as the screen sends them, then it goes on', async () => {
    const w = await off(), ids = named(w);
    for (const [place, id] of Object.entries(ids)) expect((await at('PUT', '/people', w, { [place]: id })).status).toBe(200);
    expect(await settings(w)).toMatchObject(ids);
    expect((await at('POST', '/on', w)).status).toBe(200);
  });

  it('while off a person can be moved to an empty place, which empties the old one; never while on', async () => {
    const w = await off();
    await at('PUT', '/people', w, { keeperId: w.keeper.user.id });
    expect((await at('PUT', '/people', w, { deputyId: w.keeper.user.id, keeperId: null })).status).toBe(200);
    expect(await settings(w)).toMatchObject({ keeperId: null, deputyId: w.keeper.user.id });
    await at('PUT', '/people', w, named(w));
    await at('POST', '/on', w);
    expect((await at('PUT', '/people', w, { keeperId: null })).status).toBe(400);
    expect((await settings(w)).keeperId).toBe(w.keeper.user.id);
  });

  it('refused while a place is empty, and nothing is switched on', async () => {
    const w = await off(), r = await at('POST', '/on', w);
    expect([r.status, r.body.message]).toEqual([400, 'Name the Keeper, the Deputy and the Administrator first.']);
    expect((await read(w)).since).toBeNull();
    expect(await prisma.componentHold.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });

  it('refused when a named person cannot see every case any more', async () => {
    const w = await off();
    await at('PUT', '/people', w, named(w));
    await prisma.userRole.deleteMany({ where: { userId: w.deputy.user.id } });
    const r = await at('POST', '/on', w);
    expect([r.status, r.body.message]).toEqual([400, 'The Deputy cannot see every case any more. Name another person first.']);
    expect((await read(w)).since).toBeNull();
  });

  it('refused when all three are away today', async () => {
    const w = await off();
    await at('PUT', '/people', w, named(w));
    for (const who of [w.keeper, w.deputy, w.administrator]) await leave(w, who, 0, 1);
    const r = await at('POST', '/on', w);
    expect(r.status).toBe(422);
    expect((await read(w)).since).toBeNull();
  });

  it('a second press changes nothing', async () => {
    const w = await off();
    await at('PUT', '/people', w, named(w));
    await at('POST', '/on', w);
    expect((await at('POST', '/on', w)).status).toBe(409);
    expect(await log(w, 'DEADLINES_SWITCHED_ON')).toHaveLength(1);
  });
});

describe('the three people', () => {
  it('names everybody else and what each one lacks, and nobody of another firm', async () => {
    const [w, b] = [await world(), await world()], d = await read(w);
    const of = (who: User) => d.others.find((o: { id: string }) => o.id === who.user.id);
    expect(of(w.execA).lacks).toEqual(['see every Documentation case', 'see every Process case', 'complete a case']);
    expect(of(w.manager).lacks).toEqual(['see every Documentation case']);
    expect(of(w.keeper)).toBeUndefined();
    expect(of(b.execA)).toBeUndefined();
    expect(d.others.length + d.candidates.length).toBe(d.staff.length);
  });
  it('shows them, who could take a place, and how many components each holds', async () => {
    const w = await world(), d = await read(w);
    expect(d).toMatchObject({ since: inDays(0), today: inDays(0), open: 2, safety: { suggested: 5, minimum: 3 }, workingWeekdays: [1, 2, 3, 4, 5] });
    expect(d.people.keeperId).toMatchObject({ id: w.keeper.user.id, able: true, holds: 2 }); // two undated components, given to nobody
    expect(d.candidates.map((c: { id: string }) => c.id).sort()).toEqual([w.keeper, w.deputy, w.administrator].map(p => p.user.id).sort());
    expect(d.years.map((y: { year: number }) => y.year)).toEqual([year, year + 1]);
  });
  it('refuses one person twice, and somebody who does not see every case in both departments', async () => {
    const w = await world(), ids = { keeperId: w.keeper.user.id, deputyId: w.deputy.user.id, administratorId: w.administrator.user.id };
    const twice = await at('PUT', '/people', w, { ...ids, deputyId: ids.keeperId });
    expect([twice.status, twice.body.details.fields]).toEqual([400, { deputyId: 'Choose three different people.' }]);
    const narrow = await at('PUT', '/people', w, { ...ids, deputyId: w.manager.user.id });
    expect([narrow.status, narrow.body.details.fields]).toEqual([400, { deputyId: 'Choose somebody who sees every case in Documentation and in Process, and may complete a case.' }]);
    const noChecker = await mkUser(w.tenantId, STAND_IN_PERMS.filter(p => p !== 'process:case:complete')); // a filing could reach them, and they could not check it
    expect((await at('PUT', '/people', w, { ...ids, deputyId: noChecker.user.id })).status).toBe(400);
    expect(await settings(w)).toMatchObject(ids);
  });
  it('swaps two of them, moves what they hold, and writes one line', async () => {
    const w = await world();
    const r = await at('PUT', '/people', w, { keeperId: w.deputy.user.id, deputyId: w.keeper.user.id, administratorId: w.administrator.user.id });
    expect([r.status, r.body.data.moved, r.body.data.people.keeperId]).toMatchObject([200, 2, { id: w.deputy.user.id, holds: 2 }]);
    expect(await log(w, 'DEADLINE_PEOPLE_CHANGED')).toMatchObject([{ actorUserId: w.boss.user.id, payload: { keeperId: w.deputy.user.id } }]);
  });
  it('can be named while the firm still has deadlines off', async () => {
    const w = await world(false), p = [await mkUser(w.tenantId, STAND_IN_PERMS), await mkUser(w.tenantId, STAND_IN_PERMS), await mkUser(w.tenantId, STAND_IN_PERMS)];
    const r = await at('PUT', '/people', w, { keeperId: p[0]!.user.id, deputyId: p[1]!.user.id, administratorId: p[2]!.user.id });
    expect([r.status, r.body.data.since, r.body.data.moved]).toEqual([200, null, 0]);
  });
});

describe('never all three away', () => {
  /** Keeper and Deputy are away from day 2 to day 9, so the Administrator is the last one. */
  async function lastOne(on = true) {
    const w = await world(on);
    if (!on) {
      const p = [await mkUser(w.tenantId, STAND_IN_PERMS), await mkUser(w.tenantId, STAND_IN_PERMS), await mkUser(w.tenantId, STAND_IN_PERMS)];
      Object.assign(w, { keeper: p[0], deputy: p[1], administrator: p[2] });
      await at('PUT', '/people', w, { keeperId: p[0]!.user.id, deputyId: p[1]!.user.id, administratorId: p[2]!.user.id });
    }
    expect([(await leave(w, w.keeper, 2, 9)).status, (await leave(w, w.deputy, 2, 9)).status]).toEqual([200, 200]);
    const { roleId } = await prisma.userRole.findFirstOrThrow({ where: { userId: w.administrator.user.id } });
    const permission = await prisma.permission.findUniqueOrThrow({ where: { slug: 'doc:case:view-all' } });
    const checking = await prisma.permission.findUniqueOrThrow({ where: { slug: 'process:case:complete' } });
    return { w, roleId, permissionId: permission.id, checkingId: checking.id };
  }
  const refusal = (n: number) => `On ${dmy(inDays(n))} nobody would be left to hold the deadlines. Name another person first.`;
  const doors: [string, (x: Awaited<ReturnType<typeof lastOne>>) => ReturnType<typeof call>][] = [
    ['suspend', x => call('PUT', `/users/${x.w.administrator.user.id}/suspend`, x.w.boss.token, { reason: 'test' })],
    ['remove', x => call('PUT', `/users/${x.w.administrator.user.id}/terminate`, x.w.boss.token, { reason: 'test' })],
    ['take the role', x => call('DELETE', `/roles/${x.roleId}/users/${x.w.administrator.user.id}`, x.w.boss.token)],
    ['take the permission', x => call('DELETE', `/roles/${x.roleId}/permissions/${x.permissionId}`, x.w.boss.token)],
    ['take the right to check', x => call('DELETE', `/roles/${x.roleId}/permissions/${x.checkingId}`, x.w.boss.token)],
    ['delete the role', x => call('DELETE', `/roles/${x.roleId}`, x.w.boss.token)],
  ];
  it.each(doors)('%s: refused, and nothing changed', async (_name, door) => {
    const x = await lastOne(), r = await door(x);
    expect([r.status, r.body.message]).toEqual([422, refusal(2)]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: x.w.administrator.user.id } })).status).toBe('ACTIVE');
    expect((await loadDeadlineRights(prisma, x.w.tenantId)).standIns.has(x.w.administrator.user.id)).toBe(true);
    expect(await log(x.w, 'USER_SUSPENDED')).toHaveLength(0);
  }, 30_000);
  it.each(doors)('%s: allowed as before in a firm that is off', async (_name, door) => {
    expect((await door(await lastOne(false))).status).toBeLessThan(300);
  }, 30_000);
  it('refuses a leave on whose first shared day all three are away', async () => {
    const { w } = await lastOne();
    const r = await leave(w, w.administrator, 5, 12);
    expect([r.status, r.body.message]).toEqual([422, refusal(5)]);
    expect((await leave(w, w.administrator, 10, 12)).status).toBe(200);
    expect((await read(w)).leave).toHaveLength(3);
  }, 30_000);
  it('a gap that is there already does not stop another change', async () => {
    const { w } = await lastOne();
    await prisma.userAway.create({ data: { tenantId: w.tenantId, userId: w.administrator.user.id, from: addCalendarDays(today, 3), to: addCalendarDays(today, 4), setBy: w.boss.user.id } });
    expect((await call('PUT', `/users/${w.execB.user.id}/suspend`, w.boss.token, { reason: 'test' })).status).toBe(200);
  }, 30_000);
});

describe('leave', () => {
  it('passes the work on from the first day, and back when it ends', async () => {
    const w = await world();
    const gone = await leave(w, w.keeper, 0, 6);
    expect(gone.body.data).toMatchObject({ moved: 2, people: { keeperId: { holds: 0 }, deputyId: { holds: 2 } } });
    const back = await at('POST', `/leave/${gone.body.data.leave[0].id}/end`, w);
    expect(back.body.data).toMatchObject({ moved: 2, leave: [], people: { keeperId: { holds: 2 } } });
    expect(await prisma.userAway.count({ where: { tenantId: w.tenantId } })).toBe(0); // it began today, so no day of it is left
    expect([(await log(w, 'LEAVE_ADDED')).length, (await log(w, 'LEAVE_ENDED')).length]).toEqual([1, 1]);
  });
  it('one that began earlier keeps its days up to yesterday', async () => {
    const w = await world();
    const { id } = await prisma.userAway.create({ data: { tenantId: w.tenantId, userId: w.execA.user.id, from: addCalendarDays(today, -5), to: addCalendarDays(today, 5), setBy: w.boss.user.id } });
    expect((await at('POST', `/leave/${id}/end`, w)).body.data.leave).toEqual([]);
    expect(await prisma.userAway.findUniqueOrThrow({ where: { id } })).toMatchObject({ to: addCalendarDays(today, -1) });
    expect((await at('POST', `/leave/${id}/end`, w)).status).toBe(404);
  });
  it('refuses the same days twice, a day in the past, the wrong order and nonsense', async () => {
    const w = await world();
    await leave(w, w.execA, 3, 6);
    for (const [from, to, field] of [[6, 8, 'from'], [1, 3, 'from'], [4, 5, 'from'], [-1, 2, 'from'], [9, 8, 'to'], [10, 900, 'to']] as const) {
      const r = await leave(w, w.execA, from, to);
      expect([from, to, r.status, Object.keys(r.body.details.fields)]).toEqual([from, to, 400, [field]]);
    }
    expect((await at('POST', '/leave', w, { userId: w.execA.user.id, from: '32/01/2027', to: null })).status).toBe(400);
    expect((await leave(w, w.execA, 7, 8)).status).toBe(200);
  });
  it('two at the same moment for one person: one is refused', async () => {
    const w = await world(false);
    const both = await Promise.all([leave(w, w.execA, 3, 6), leave(w, w.execA, 5, 8)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 400]);
  });
});

describe('days', () => {
  const wednesday = () => { let n = 1; while (addCalendarDays(today, n).getUTCDay() !== 3) n++; return n; }; // the next Wednesday
  it('office days change, at least one is needed', async () => {
    const w = await world();
    expect((await at('PUT', '/office-days', w, { workingWeekdays: [1, 2, 3, 4, 5, 6] })).body.data.workingWeekdays).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await at('PUT', '/office-days', w, { workingWeekdays: [] })).status).toBe(400);
    expect(await log(w, 'CASE_CALENDAR_UPDATED')).toHaveLength(1);
  });
  it('a holiday from tomorrow on, once, with a name; one that has passed stays', async () => {
    const w = await world(), n = wednesday();
    const added = await at('POST', '/holidays', w, { date: inDays(n), name: ' Diwali ' });
    expect(added.body.data.holidays).toMatchObject([{ date: inDays(n), name: 'Diwali' }]);
    expect((await at('POST', '/holidays', w, { date: inDays(n), name: 'Again' })).status).toBe(409);
    expect((await at('POST', '/holidays', w, { date: inDays(0), name: 'Today' })).body.details.fields).toEqual({ date: 'Choose a day after today.' });
    expect((await at('POST', '/holidays', w, { date: inDays(n + 1), name: '' })).status).toBe(400);
    expect((await at('DELETE', `/holidays/${added.body.data.holidays[0].id}`, w)).body.data.holidays).toEqual([]);
    const { id: calendarId } = await prisma.workingCalendar.findUniqueOrThrow({ where: { tenantId: w.tenantId } });
    const past = await prisma.calendarHoliday.create({ data: { tenantId: w.tenantId, calendarId, date: addCalendarDays(today, -3), label: 'Past' } });
    expect((await at('DELETE', `/holidays/${past.id}`, w)).status).toBe(400);
  });
  it('the calendar address the app already had answers as before, and counts here too', async () => {
    const w = await world();
    const r = await call('POST', '/case-calendar/holidays', w.boss.token, { date: inDays(4), label: 'Old way' });
    expect([r.status, Object.keys(r.body.data).sort()]).toEqual([201, ['calendarId', 'createdAt', 'date', 'id', 'label', 'tenantId']]);
    expect((await read(w)).holidays).toMatchObject([{ name: 'Old way' }]);
    expect(Object.keys((await call('PUT', '/case-calendar', w.boss.token, { workingWeekdays: [1, 2] })).body.data)).toContain('holidays');
    expect((await call('DELETE', `/case-calendar/holidays/${r.body.data.id}`, w.boss.token)).body.data).toEqual({ id: r.body.data.id });
  });
  it('a year is confirmed once, with name and time; only this year and later', async () => {
    const w = await world();
    await prisma.holidayYear.deleteMany({ where: { tenantId: w.tenantId } });
    expect((await read(w)).years).toEqual([{ year, confirmedBy: null, confirmedAt: null }, { year: year + 1, confirmedBy: null, confirmedAt: null }]);
    const r = await at('POST', `/years/${year}/confirm`, w);
    expect(r.body.data.years[0]).toMatchObject({ year, confirmedBy: expect.any(String), confirmedAt: expect.any(String) });
    expect((await at('POST', `/years/${year}/confirm`, w)).status).toBe(409);
    for (const y of [year - 1, year + 11, 'next']) expect((await at('POST', `/years/${y}/confirm`, w)).status).toBe(400);
  });
  it('safety days change what is refused next, not the dates already saved', async () => {
    const w = await world(), dates = (proposed: number) => ({ assigneeUserId: w.execA.user.id, dates: { actualDate: inDays(60), proposedDate: inDays(proposed), source: 'Letter' } });
    let near = 56; while ([0, 6].includes(addCalendarDays(today, near).getUTCDay())) near--; // open, 3 office days fit but 10 do not
    expect((await post(assignUrl(w.selA), w.manager.token, dates(near - 2 - ([1, 2].includes(addCalendarDays(today, near).getUTCDay()) ? 2 : 0)))).status).toBe(200);
    const saved = await prisma.componentDeadline.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect((await at('PUT', '/safety-days', w, { suggested: 12, minimum: 10 })).body.data.safety).toEqual({ suggested: 12, minimum: 10 });
    const r = await post(assignUrl(w.selB), w.manager.token, { ...dates(0), dates: { ...dates(0).dates, proposedDate: toKey(saved.proposedDate!) } });
    expect([r.status, r.body.details.fields.proposedDate]).toEqual([400, expect.stringContaining('Keep at least 10 safety days.')]);
    expect((await prisma.componentDeadline.findFirstOrThrow({ where: { tenantId: w.tenantId } })).proposedDate).toEqual(saved.proposedDate);
    for (const bad of [{ suggested: 5, minimum: 2 }, { suggested: 3, minimum: 4 }, { suggested: 31, minimum: 3 }, { suggested: 5.5, minimum: 3 }, {}]) expect((await at('PUT', '/safety-days', w, bad)).status).toBe(400);
  });
});

it('one question for all rights gives what the rules for each place give', async () => {
  const w = await world(), rights = await loadDeadlineRights(prisma, w.tenantId);
  await mkUser(w.tenantId, [...new Set([...MANAGER_PERMS, ...EXEC_PERMS])], true);
  const suspended = await mkUser(w.tenantId, STAND_IN_PERMS);
  await mkUser(w.tenantId, STAND_IN_PERMS.filter(p => p !== 'process:case:complete'));
  await prisma.user.update({ where: { id: suspended.user.id }, data: { status: 'SUSPENDED' } });
  const active = { tenantId: w.tenantId, deletedAt: null, status: 'ACTIVE' as const }, holds = (...s: string[]) => ({ ...active, AND: s.map(x => holdsPermissionWhere(w.tenantId, x)) });
  const again = await loadDeadlineRights(prisma, w.tenantId);
  for (const [set, where] of [[again.workers, componentAssigneeWhere(w.tenantId)], [again.owners, caseOwnerWhere(w.tenantId)], [again.docs, holds('doc:view')],
    [again.standIns, holds('process:case:view-all', 'doc:case:view-all', 'process:case:complete')], [again.checkers, holds('process:case:view-all', 'process:case:complete')], [again.daters, holds('process:assign')]] as const) {
    expect([...set].sort()).toEqual((await prisma.user.findMany({ where, select: { id: true } })).map(u => u.id).sort());
  }
  expect(again.workers).toEqual(rights.workers); // a system role never makes a worker
});
