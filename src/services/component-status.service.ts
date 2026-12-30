import { ComponentProcessStatus, DocCaseStatus, DocEventType, Prisma, PrismaClient, ProcessHandoffState } from '@prisma/client';
import type { AuditService } from './audit.service';
import type { TenantContext } from './documentation.service';
import { extras } from './component-holder.service';
import { loadStatusLists, StatusLists } from './status-lists.service';
import { today as indiaToday } from '../domain/billing';
import { daysLate, Stage, StatusRule, usualNext } from '../domain/status-rules';
import { toKey } from './case-planning.dates';
import { assigneeDisplayName, loadComponentAssignees } from '../utils/policy-assignment-shape';

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;
type Dates = { proposedDate: Date | null; actualDate: Date } | null;
export type EventKind = 'SELECTED' | 'AUTOMATIC' | 'CYCLE_ENDED' | 'COMPLETED' | 'REOPENED' | 'CYCLE_REVERSED' | 'RESET';
type Named = { id: string; name: string } | null;

/** How a finished component went, as it was written down that day. No dates: nothing is claimed. */
export type ResultView = { on: string | null; proposedDate: string | null; actualDate: string | null; daysLate: number | null };
/** Empty while the old deadline rules are on: statuses are not used then. What is not so is left out; a person can have over a thousand rows. */
export type StatusView = {
  status?: { name: string; stage: Stage; archived?: true; oldList?: true } | null;
  /** Only from the second cycle on. */
  claimCycle?: number;
  usualNext?: string;
  /** The firm has a list and the case is in work. Whether it is this reader's component is for the page to know. */
  canChangeStatus?: true;
  result?: ResultView;
};

export const STATUS_SELECT = {
  id: true, processStatus: true, statusId: true, statusVersion: true, claimCycle: true, statusChangedAt: true, component: { select: { statusListId: true } },
} satisfies Prisma.DocCasePolicyComponentSelect;
export type StatusRow = Prisma.DocCasePolicyComponentGetPayload<{ select: typeof STATUS_SELECT }>;

export const inWork = (c: { status: DocCaseStatus; processHandoffState: ProcessHandoffState }) => c.status === 'TRANSFERRED_TO_PROCESS' && c.processHandoffState === 'ACCEPTED';

/** The list a component chooses from today: its own, or the firm's default. */
export const presentList = (lists: StatusLists, own: string | null) => lists.find(l => (own ? l.id === own : l.isDefault)) ?? null;
/** The usual next, in the present list. A status of another list has no place in it: the first one then. */
export const nextIn = (list: { statuses: StatusRule[] } | null, statusId: string | null) => (list ? usualNext(list.statuses, statusId) : null);

export function statusView(lists: StatusLists, r: StatusRow, window: boolean, result?: ResultView): StatusView {
  if (extras.on) return {};
  const list = presentList(lists, r.component.statusListId), open = r.processStatus !== 'COMPLETED';
  const home = lists.find(l => l.statuses.some(s => s.id === r.statusId)), now = home?.statuses.find(s => s.id === r.statusId), next = open ? nextIn(list, r.statusId) : null;
  return {
    status: now ? { name: now.name, stage: now.stage, ...(now.archived && { archived: true }), ...(home !== list && { oldList: true }) } : null,
    ...(r.claimCycle > 1 && { claimCycle: r.claimCycle }),
    ...(next && { usualNext: next.name }),
    ...(window && open && list?.statuses.some(s => !s.archived) && { canChangeStatus: true as const }),
    ...(!open && result && { result }),
  };
}

const key = (d: Date | null) => d && toKey(d);
/** Results of finished components: the written one; before there was one, worked out from the day it was completed. */
export async function loadResults(db: Db, tenantId: string, rows: { id: string; processStatus: ComponentProcessStatus; statusChangedAt: Date | null }[]): Promise<Map<string, ResultView>> {
  const done = rows.filter(r => r.processStatus === 'COMPLETED'), ids = done.map(r => r.id);
  if (!ids.length) return new Map();
  const [written, dated] = await Promise.all([
    db.componentStatusEvent.findMany({ where: { tenantId, selectionId: { in: ids }, kind: 'COMPLETED' }, orderBy: { version: 'asc' }, select: { selectionId: true, endedOn: true, proposedDate: true, actualDate: true, daysLate: true } }),
    db.componentDeadline.findMany({ where: { tenantId, selectionId: { in: ids }, closedAt: null }, select: { selectionId: true, proposedDate: true, actualDate: true } }),
  ]);
  const last = new Map(written.map(w => [w.selectionId, w])), dates = new Map(dated.map(d => [d.selectionId, d]));
  return new Map(done.map(r => {
    const w = last.get(r.id), d = dates.get(r.id) ?? null, on = r.statusChangedAt && indiaToday(r.statusChangedAt);
    return [r.id, w ? { on: key(w.endedOn), proposedDate: key(w.proposedDate), actualDate: key(w.actualDate), daysLate: w.daysLate }
      : { on: key(on), proposedDate: key(d?.proposedDate ?? null), actualDate: key(d?.actualDate ?? null), daysLate: on && daysLate(on, d) }];
  }));
}

/** The status of these components, for a page that knows only their ids. */
export async function loadStatusViews(db: Db, tenantId: string, ids: string[], window: boolean): Promise<Record<string, StatusView>> {
  if (!ids.length) return {};
  const [lists, rows] = await Promise.all([loadStatusLists(db, tenantId), db.docCasePolicyComponent.findMany({ where: { tenantId, id: { in: ids } }, select: STATUS_SELECT })]);
  const results = await loadResults(db, tenantId, rows);
  return Object.fromEntries(rows.map(r => [r.id, statusView(lists, r, window, results.get(r.id))]));
}

export const openDates = (tx: Tx, tenantId: string, selectionId: string) =>
  tx.componentDeadline.findFirst({ where: { tenantId, selectionId, closedAt: null }, select: { proposedDate: true, actualDate: true } });

/** The result columns of a line that ends a cycle or completes the component: today in India, against the dates of now. */
export const resultOf = (dates: Dates, now: Date) => {
  const on = indiaToday(now);
  return { endedOn: on, proposedDate: dates?.proposedDate ?? null, actualDate: dates?.actualDate ?? null, daysLate: daysLate(on, dates) };
};

export type EventLine = {
  kind: EventKind; claimCycle: number; round: number; from?: Named; to?: Named; reason?: string; reversesEventId?: string; recordedLater?: true;
} & Partial<ReturnType<typeof resultOf>>;

/** The lines of one change, in order. They share its version, so they can be told apart from every other change. */
export async function addStatusHistory(tx: Tx, ctx: TenantContext, selectionId: string, version: number, now: Date, lines: EventLine[]): Promise<void> {
  await tx.componentStatusEvent.createMany({
    data: lines.map(({ from, to, ...l }, step) => ({
      ...l, tenantId: ctx.tenantId, selectionId, version, step, actorUserId: ctx.userId, createdAt: now,
      fromStatusId: from?.id ?? null, fromName: from?.name ?? null, toStatusId: to?.id ?? null, toName: to?.name ?? null,
    })),
  });
}

/** Moves a component between Not started, In progress and Completed, with its case event and audit row. Start, Complete, Reopen and a status choice all use it. */
export async function moveProcess(
  tx: Tx, audit: AuditService, ctx: TenantContext, at: { caseId: string; selectionId: string; now: Date },
  action: string, from: ComponentProcessStatus, to: ComponentProcessStatus,
): Promise<number> {
  const { caseId, selectionId, now } = at;
  const upd = await tx.docCasePolicyComponent.updateMany({
    where: { id: selectionId, tenantId: ctx.tenantId, deletedAt: null, processStatus: from },
    data: { processStatus: to, statusChangedAt: now },
  });
  if (!upd.count) return 0;
  await tx.docCaseEvent.create({ // the one moment of this change, on every record of it: repair-component-statuses.ts tells changes apart by it
    data: { tenantId: ctx.tenantId, caseId, eventType: DocEventType.PROCESS_COMPONENT_STATUS_CHANGED, actorUserId: ctx.userId, payload: { selectionId, from, to, action }, createdAt: now },
  });
  await audit.appendInTx(tx, {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED', entityType: 'DocCasePolicyComponent', entityId: selectionId,
    operation: 'UPDATE', payload: { caseId, selectionId, from, to },
  });
  return upd.count;
}

/** A component taken off its case and chosen again starts from nothing. What it had stays in the history. */
export async function resetStatus(tx: Tx, ctx: TenantContext, row: { id: string; statusId: string | null; statusVersion: number; claimCycle: number; round: number }): Promise<{ statusId: null; claimCycle: 1; statusVersion: number }> {
  const version = row.statusVersion + 1;
  const [was, lines] = await Promise.all([
    row.statusId ? tx.componentStatus.findFirst({ where: { id: row.statusId, tenantId: ctx.tenantId }, select: { id: true, name: true } }) : null,
    tx.componentStatusEvent.count({ where: { tenantId: ctx.tenantId, selectionId: row.id } }),
  ]);
  if (was || lines) await addStatusHistory(tx, ctx, row.id, version, new Date(), [{ kind: 'RESET', claimCycle: row.claimCycle, round: row.round, from: was }]);
  return { statusId: null, claimCycle: 1, statusVersion: version };
}

/** What Reopen brings back: the status before the choice that completed it. Undefined: Mark complete did, so the status stays. */
export async function beforeCompletion(tx: Tx, tenantId: string, selectionId: string): Promise<Named | undefined> {
  const last = await tx.componentStatusEvent.findFirst({ where: { tenantId, selectionId }, orderBy: [{ version: 'desc' }, { step: 'desc' }], select: { kind: true, version: true } });
  if (last?.kind !== 'COMPLETED') return undefined;
  const chosen = await tx.componentStatusEvent.findFirst({ where: { tenantId, selectionId, version: last.version, kind: 'SELECTED' }, select: { fromStatusId: true, fromName: true } });
  return chosen ? (chosen.fromStatusId ? { id: chosen.fromStatusId, name: chosen.fromName! } : null) : undefined;
}

/** The latest cycle start that can still be undone, and the choice that made it. A reset ends what came before it. */
export async function lastCycleStart(db: Db, tenantId: string, selectionId: string) {
  const mine = { tenantId, selectionId };
  const reset = await db.componentStatusEvent.findFirst({ where: { ...mine, kind: 'RESET' }, orderBy: { version: 'desc' }, select: { version: true } });
  const ended = await db.componentStatusEvent.findFirst({ where: { ...mine, kind: 'CYCLE_ENDED', reversed: null, version: { gt: reset?.version ?? 0 } }, orderBy: { version: 'desc' } });
  if (!ended) return null;
  const chosen = await db.componentStatusEvent.findFirstOrThrow({ where: { ...mine, version: ended.version, kind: 'SELECTED' }, select: { fromStatusId: true, fromName: true } });
  return { ended, back: chosen.fromStatusId ? { id: chosen.fromStatusId, name: chosen.fromName! } : null };
}

/** The status part of the history, newest first; the lines of a cycle start that was reversed say so. */
export async function statusHistory(db: PrismaClient, tenantId: string, selectionId: string, most: number) {
  const rows = await db.componentStatusEvent.findMany({ where: { tenantId, selectionId }, orderBy: [{ version: 'desc' }, { step: 'desc' }], take: most });
  const undone = new Set(rows.map(r => r.reversesEventId)), reversed = new Set(rows.filter(r => undone.has(r.id)).map(r => r.version));
  const people = await loadComponentAssignees(db, tenantId, rows.map(r => r.actorUserId));
  return rows.map(r => ({
    id: r.id, round: r.round, at: r.createdAt, kind: `STATUS_${r.kind}`, who: people.has(r.actorUserId) ? assigneeDisplayName(people.get(r.actorUserId)!) : null,
    claimCycle: r.claimCycle, fromStatus: r.fromName, toStatus: r.toName,
    ...(r.endedOn && { endedOn: toKey(r.endedOn), proposedDate: key(r.proposedDate), ...(r.actualDate && { actualDate: toKey(r.actualDate) }), daysLate: r.daysLate }),
    ...(r.reason && { reason: r.reason }), ...(reversed.has(r.version) && { reversed: true }), ...(r.recordedLater && { recordedLater: true }),
  }));
}
