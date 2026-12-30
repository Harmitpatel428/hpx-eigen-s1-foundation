/** Every address of the deadlines, tried with the records of another firm and with those a role may not reach. */
import { randomUUID } from 'crypto';
import { fakeStore } from '../helpers/file-store';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';

import { today as indiaToday } from '../../src/domain/billing';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { call, EXEC_PERMS, MANAGER_PERMS, mkUser, prisma, seedWorld, startServer, STAND_IN_PERMS, stopServer } from '../helpers/process-world';

const today = indiaToday(), inDays = (n: number) => toKey(addCalendarDays(today, n));
type World = Awaited<ReturnType<typeof seedWorld>>;
let ours: World, theirs: World, early: { caseId: string; sel: string };
const people: Record<string, string | undefined> = {};
const holiday: Record<string, string> = {}, leave: Record<string, string> = {}, filing: Record<string, string> = {}, stop: Record<string, string> = {};

beforeAll(async () => {
  fakeStore();
  await startServer();
  [ours, theirs] = [await seedWorld({ deadlinesSince: addCalendarDays(today, -10) }), await seedWorld({ deadlinesSince: addCalendarDays(today, -10) })];
  for (const w of [ours, theirs]) {
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { assignedTo: w.execA.user.id, assignedAt: new Date(), assignedBy: w.manager.user.id } });
    await prisma.componentDeadline.create({ data: { tenantId: w.tenantId, selectionId: w.selA, actualDate: addCalendarDays(today, 60), proposedDate: addCalendarDays(today, 40), source: 'Sample', setBy: w.manager.user.id } });
    const calendar = await prisma.workingCalendar.create({ data: { tenantId: w.tenantId } });
    holiday[w.tenantId] = (await prisma.calendarHoliday.create({ data: { tenantId: w.tenantId, calendarId: calendar.id, date: addCalendarDays(today, 100), label: 'Sample' } })).id;
    // Component B is filed and waits for its check; A is asked to be stopped.
    filing[w.tenantId] = (await prisma.componentFiling.create({ data: { tenantId: w.tenantId, selectionId: w.selB, round: 1, number: 'SECRET', numberKey: 'SECRET', filedOn: today, filedBy: w.deputy.user.id, uploadId: randomUUID(), storageKey: 'k', originalFilename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1, checksum: 'c' } })).id;
    stop[w.tenantId] = (await prisma.componentStop.create({ data: { tenantId: w.tenantId, selectionId: w.selA, round: 1, reason: 'x', askedBy: w.deputy.user.id } })).id;
    leave[w.tenantId] = (await prisma.userAway.create({ data: { tenantId: w.tenantId, userId: w.execB.user.id, from: addCalendarDays(today, 5), to: addCalendarDays(today, 6), setBy: w.manager.user.id } })).id;
  }
  // A case of our own firm that is still in Documentation: only who sees every Documentation case may touch its dates.
  const lead = await prisma.lead.create({ data: { tenantId: ours.tenantId, firstName: 'Early', lastName: 'Bird' } });
  const c = await prisma.docCase.create({ data: { tenantId: ours.tenantId, leadId: lead.id, createdBy: ours.manager.user.id } });
  const pa = await prisma.docCasePolicyAssignment.create({ data: { tenantId: ours.tenantId, caseId: c.id, caseTypeId: ours.caseType.id, createdBy: ours.manager.user.id } });
  early = { caseId: c.id, sel: (await prisma.docCasePolicyComponent.create({ data: { tenantId: ours.tenantId, caseId: c.id, policyAssignmentId: pa.id, componentId: ours.compA.id } })).id };
  Object.assign(people, {
    keeper: ours.keeper.token, deputy: ours.deputy.token, administrator: ours.administrator.token, 'process manager': ours.manager.token, 'process staff': ours.execA.token, 'other process staff': ours.execB.token,
    'documentation staff': (await mkUser(ours.tenantId, ['doc:view'])).token, 'documentation manager': (await mkUser(ours.tenantId, ['doc:view', 'doc:case:view-all'])).token, 'sales staff': (await mkUser(ours.tenantId, ['lead:view'])).token, nobody: undefined,
  });
}, 90_000);
afterAll(stopServer, 60_000);

const DATES = { actualDate: inDays(60), proposedDate: inDays(40), source: 'Sample' };
/** [method, address, body]: each one that takes the id of a record. */
const doors = (sel: string, w: World): [Parameters<typeof call>[0], string, unknown?][] => [
  ['GET', `/process/components/${sel}`], ['GET', `/process/components/${sel}/history`], ['GET', `/process/cases/${w.caseId}`],
  ['POST', `/process/components/${sel}/accept`], ['POST', `/process/components/${sel}/next-step`, { text: 'x', day: inDays(0) }], ['POST', `/process/components/${sel}/more-days`, { day: inDays(41), reason: 'x' }],
  ['POST', `/process/components/${sel}/more-days/refuse`, { reason: 'x' }], ['POST', `/process/components/${sel}/deadline`, DATES], ['PATCH', `/process/components/${sel}/deadline`, { version: 1, proposedDate: inDays(38), reason: 'x' }],
  ['POST', `/process/components/${sel}/assign`, { assigneeUserId: ours.execB.user.id }],
  ['GET', `/process/components/${sel}/closing?number=SECRET`], ['POST', `/process/components/${sel}/filing/upload-url`, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 9 }],
  ['POST', `/process/components/${sel}/filing`, { number: 'N', filedOn: inDays(0), uploadId: filing[w.tenantId], fileName: 'a.pdf' }], ['POST', `/process/components/${sel}/filing/check`, { filingId: filing[w.tenantId], right: true }],
  ['POST', `/process/components/${sel}/stop`, { reason: 'x' }], ['POST', `/process/components/${sel}/stop/answer`, { stopId: stop[w.tenantId], agree: true }], ['POST', `/process/components/${sel}/round`, { ...DATES, round: 1 }],
  ['GET', `/process/files/${filing[w.tenantId]}/content`],
  ['DELETE', `/settings/deadlines/holidays/${holiday[w.tenantId]}`], ['POST', `/settings/deadlines/leave/${leave[w.tenantId]}/end`],
];
/** Everything of a firm that these addresses could change. */
const state = async (tenantId: string) => JSON.stringify(await Promise.all([
  prisma.tenantSettings.findMany({ where: { tenantId } }), prisma.docCasePolicyComponent.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.componentDeadline.findMany({ where: { tenantId }, orderBy: { selectionId: 'asc' } }),
  prisma.componentDeadlineEvent.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.componentHold.findMany({ where: { tenantId }, orderBy: { selectionId: 'asc' } }), prisma.userAway.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
  prisma.calendarHoliday.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.holidayYear.findMany({ where: { tenantId }, orderBy: { year: 'asc' } }), prisma.deadlineDayCheck.findMany({ where: { tenantId }, orderBy: { day: 'asc' } }), prisma.componentPassedOver.count({ where: { tenantId } }), prisma.componentFiling.findMany({ where: { tenantId } }), prisma.componentStop.findMany({ where: { tenantId } }), prisma.auditLog.count({ where: { tenantId } }),
]), (_k, v) => (typeof v === 'bigint' ? String(v) : v));

describe('another firm', () => {
  it('nobody of ours gets in by its ids, through any address, and nothing of it changes', async () => {
    const before = await state(theirs.tenantId), open: string[] = [];
    for (const [who, token] of Object.entries(people)) for (const [m, path, body] of doors(theirs.selA, theirs)) {
      const { status } = await call(m, path, token, body);
      if (![401, 403, 404].includes(status)) open.push(`${who} ${m} ${path}: ${status}`);
    }
    expect(open).toEqual([]);
    expect(await state(theirs.tenantId)).toBe(before);
  }, 60_000); // every door for every one of our people: past the 5 s default on a busy run
  it('its people cannot be named here: as Keeper, on leave, or for a component', async () => {
    const before = await state(ours.tenantId), foreign = theirs.keeper.user.id, t = ours.administrator.token;
    expect((await call('PUT', '/settings/deadlines/people', t, { keeperId: foreign, deputyId: ours.deputy.user.id, administratorId: ours.administrator.user.id })).status).toBe(404);
    expect((await call('POST', '/settings/deadlines/leave', t, { userId: foreign, from: inDays(1), to: inDays(2) })).status).toBe(404);
    expect(await call('POST', `/process/components/${ours.selA}/assign`, t, { assigneeUserId: foreign })).toMatchObject({ status: 400, body: { message: 'Assignee is not eligible for Process components.' } });
    expect(await state(ours.tenantId)).toBe(before);
  });
  it('no list, count or name of it is ever in an answer', async () => {
    const theirIds = [theirs.caseId, theirs.selA, theirs.selB, ...(await prisma.user.findMany({ where: { tenantId: theirs.tenantId } })).flatMap(u => [u.id, u.email.split('@')[0]!])];
    for (const token of [ours.administrator.token, ours.manager.token, ours.execA.token]) for (const path of ['/process/cases', '/process/components/mine', '/process/calendar', '/process/dashboard', '/process/deadlines?list=decide', '/process/deadlines?list=soon', '/process/deadlines?list=undated', '/process/deadlines?list=closed', '/settings/deadlines']) {
      const text = JSON.stringify((await call('GET', path, token)).body);
      expect(theirIds.filter(id => text.includes(id))).toEqual([]);
    }
  });
});

describe('our own firm', () => {
  const tries = async (allowed: Record<string, string[]>, list: [string, Parameters<typeof call>[0], string, unknown?][]) => {
    const got: string[] = [];
    for (const [name, m, path, body] of list) for (const [who, token] of Object.entries(people)) {
      const { status } = await call(m, path, token, body);
      if ([401, 403, 404].includes(status) === !!allowed[name]?.includes(who)) got.push(`${who} ${name}: ${status}`);
    }
    return got;
  };
  const VIEW_ALL = ['keeper', 'deputy', 'administrator', 'process manager'];
  it('who may look', async () => {
    expect(await tries(
      { list: VIEW_ALL, history: VIEW_ALL, component: [...VIEW_ALL, 'process staff'], settings: ['administrator'], calendar: [...VIEW_ALL, 'process staff', 'other process staff'] },
      [['list', 'GET', '/process/deadlines?list=decide'], ['history', 'GET', `/process/components/${ours.selA}/history`], ['component', 'GET', `/process/components/${ours.selA}`], ['settings', 'GET', '/settings/deadlines'], ['calendar', 'GET', '/process/calendar']],
    )).toEqual([]);
  });
  it('who may change: everything below is nonsense, so whoever is let in gets a 400 or 422 and nothing changes', async () => {
    const before = await state(ours.tenantId);
    expect(await tries(
      { deadline: VIEW_ALL, refuse: VIEW_ALL, close: [...VIEW_ALL], people: ['administrator'], safety: ['administrator'], week: ['administrator'], leave: ['administrator'], holiday: ['administrator'], year: ['administrator'], more: ['process staff'] },
      [['deadline', 'POST', `/process/components/${ours.selB}/deadline`, {}], ['refuse', 'POST', `/process/components/${ours.selA}/more-days/refuse`, {}], ['close', 'POST', '/process/deadlines/close', {}], ['more', 'POST', `/process/components/${ours.selA}/more-days`, { day: 'x', reason: '' }],
        ['safety', 'PUT', '/settings/deadlines/safety-days', { suggested: 2, minimum: 2 }], ['week', 'PUT', '/settings/deadlines/office-days', { workingWeekdays: [] }], ['leave', 'POST', '/settings/deadlines/leave', {}], ['holiday', 'POST', '/settings/deadlines/holidays', {}], ['year', 'POST', '/settings/deadlines/years/1999/confirm']],
    )).toEqual([]);
    expect(await state(ours.tenantId)).toBe(before);
  });
  it('a case still in Documentation: closed to a Process manager who does not see every Documentation case', async () => {
    const before = await state(ours.tenantId), m = ours.manager.token;
    expect((await call('POST', `/process/components/${early.sel}/deadline`, m, DATES)).status).toBe(404);
    expect((await call('GET', `/process/components/${early.sel}/history`, m)).status).toBe(404);
    expect((await call('POST', `/process/components/${early.sel}/next-step`, m, { text: 'x', day: inDays(0) })).status).toBe(404);
    const lines = (await call('GET', '/process/deadlines?list=undated', m)).body.data;
    expect(JSON.stringify(lines)).not.toContain(early.sel);
    expect(JSON.stringify((await call('GET', '/process/deadlines?list=undated', ours.keeper.token)).body.data)).toContain(early.sel);
    expect(await state(ours.tenantId)).toBe(before);
  });
  it('staff read no history, no word of a manager and no name on leave', async () => {
    expect((await call('POST', `/process/components/${ours.selA}/next-step`, ours.keeper.token, { text: 'SECRET WORD', day: inDays(0) })).status).toBeLessThan(500);
    const text = JSON.stringify([(await call('GET', `/process/components/${ours.selA}`, ours.execA.token)).body, (await call('GET', '/process/components/mine', ours.execA.token)).body]);
    expect(text).not.toMatch(/SECRET WORD|"step"|events|history/);
  });
  it('the history can be neither changed nor removed, not even from inside the server', async () => {
    await call('POST', `/process/components/${ours.selA}/accept`, ours.execA.token);
    const line = await prisma.componentDeadlineEvent.findFirstOrThrow({ where: { tenantId: ours.tenantId } });
    await expect(prisma.componentDeadlineEvent.update({ where: { id: line.id }, data: { kind: 'ACCEPTED' } })).rejects.toThrow();
    await expect(prisma.componentDeadlineEvent.delete({ where: { id: line.id } })).rejects.toThrow();
  });
  it('a role that loses its rights loses them at the next press', async () => {
    const { user, token } = await mkUser(ours.tenantId, STAND_IN_PERMS);
    expect((await call('GET', '/process/deadlines', token)).status).toBe(200);
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    expect((await call('GET', '/process/deadlines', token)).status).toBe(403);
    expect([MANAGER_PERMS, EXEC_PERMS].flat()).not.toContain('role:manage');
  });
});
