/**
 * The sample calendar of plan.md section 9 in a real database: January 2027, only the clock is set by hand.
 * ravi = execA, priya = execB, meera = manager (case owner), then keeper, deputy, administrator.
 */
import { jest } from '@jest/globals';
import { indiaMoment } from '../../src/domain/holder';
import { ProcessComponentService } from '../../src/services/process-component.service';
import { DeadlineSettingsService } from '../../src/services/deadline-settings.service';
import { prisma, seedWorld } from './process-world';

export const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
/** Sets the clock: '2027-01-04 10:00', Indian time. */
export const clock = (s: string) => jest.useFakeTimers({
  now: indiaMoment(day(s.slice(0, 10)), s.slice(11)),
  doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
});
export const components = new ProcessComponentService(prisma);
export const settings = new DeadlineSettingsService(prisma);
export const DATES = { actualDate: '2027-01-29', proposedDate: '2027-01-21', source: 'Sample letter' };
export type January = Awaited<ReturnType<typeof january>>;

export async function january() {
  clock('2027-01-04 09:00');
  const w = await seedWorld({ deadlinesSince: day('2027-01-04') });
  const calendar = await prisma.workingCalendar.create({ data: { tenantId: w.tenantId } });
  await prisma.calendarHoliday.createMany({ data: ['2027-01-14', '2027-01-26'].map(d => ({ tenantId: w.tenantId, calendarId: calendar.id, date: day(d), label: 'Sample' })) });
  // Made before the clock of the sample begins, whatever today is.
  await prisma.docCasePolicyComponent.updateMany({ where: { tenantId: w.tenantId }, data: { createdAt: day('2026-12-01') } });
  const who = { ravi: w.execA.user.id, priya: w.execB.user.id, meera: w.manager.user.id, anand: w.keeper.user.id, sunita: w.deputy.user.id, kavita: w.administrator.user.id };
  return { ...w, who, as: (p: keyof typeof who) => ({ tenantId: w.tenantId, userId: who[p] }), nameOf: (id: string | null) => (Object.entries(who).find(([, v]) => v === id)?.[0] ?? null) };
}

export const everything = { viewAll: true, documentation: true };
export const own = { viewAll: false, documentation: false };

/** Every change of Holder that is saved, as 'day time person'. */
export async function savedHolders(w: January, selectionId = w.selA): Promise<string[]> {
  const rows = await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId, kind: 'HOLDER_CHANGED' }, orderBy: [{ createdAt: 'asc' }] });
  return rows.map(r => `${new Date(r.createdAt.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ')} ${w.nameOf((r.payload as { to: string | null }).to)}`);
}
/** Every change as a manager reads it now, saved or not. */
export async function shownHolders(w: January, selectionId = w.selA): Promise<string[]> {
  const names = new Map((await prisma.user.findMany({ where: { tenantId: w.tenantId }, select: { id: true, email: true } })).map(u => [u.email.split('@')[0]!, u.id]));
  const lines = await components.history(w.as('anand'), selectionId, true);
  return lines.filter(l => l.kind === 'HOLDER_CHANGED').reverse().map(l => `${new Date(l.at.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ')} ${w.nameOf(l.toName ? names.get(l.toName) ?? null : null)}`);
}
