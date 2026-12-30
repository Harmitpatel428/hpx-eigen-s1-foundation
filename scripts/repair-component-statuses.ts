/**
 * After the release before component statuses has run for a while (an undo), and before the present one takes over
 * again: finds every component whose state is no longer what its status history says, and adds the lines that are
 * missing. It never changes or removes a line. What it cannot explain it lists for a person.
 *
 *   node dist/scripts/repair-component-statuses.js            only reads and lists (the database itself refuses writes)
 *   node dist/scripts/repair-component-statuses.js --write    adds the lines. Take a backup first.
 *
 * A second run finds nothing.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from '../src/services/audit.service';
import { addStatusHistory, beforeCompletion, EventLine, openDates, resultOf } from '../src/services/component-status.service';

type Tx = Prisma.TransactionClient;
type Found = { selectionId: string; lines: EventLine[]; at: Date; actor: string; data: { statusId?: string | null; claimCycle?: number } };
export type Repair = { selectionId: string; caseId: string; does: string[] } | { selectionId: string; caseId: string; person: string };

/** The dates as they were on that day: a change made after it says what stood there before. */
async function datesThen(tx: Tx, tenantId: string, selectionId: string, round: number, at: Date) {
  const next = await tx.componentDeadlineEvent.findFirst({ where: { tenantId, selectionId, round, createdAt: { gt: at }, kind: { in: ['DATED', 'PROPOSED_CHANGED', 'ACTUAL_CHANGED'] } }, orderBy: { createdAt: 'asc' } });
  if (!next) return openDates(tx, tenantId, selectionId);
  const { before } = next.payload as { before?: { actualDate: string; proposedDate: string | null } };
  return before ? { actualDate: new Date(before.actualDate), proposedDate: before.proposedDate ? new Date(before.proposedDate) : null } : null;
}

/** What the history lacks of one component; null when nothing. Text: a person has to look. */
async function missing(tx: Tx, tenantId: string, id: string): Promise<Found | string | null> {
  const s = await tx.docCasePolicyComponent.findFirstOrThrow({ where: { tenantId, id }, include: { status: { select: { id: true, name: true } } } });
  const last = await tx.componentStatusEvent.findFirst({ where: { tenantId, selectionId: id }, orderBy: [{ version: 'desc' }, { step: 'desc' }] });
  if (!last) return s.statusId || s.claimCycle !== 1 ? 'It has a status but no history.' : null;

  // Every move writes its line and `statusChangedAt` with one time: later than the last line means the old release moved it.
  const later = !!s.statusChangedAt && s.statusChangedAt > last.createdAt;
  const moves = later ? (await tx.docCaseEvent.findMany({ where: { tenantId, caseId: s.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED', createdAt: { gt: last.createdAt }, payload: { path: ['selectionId'], equals: id } }, orderBy: { createdAt: 'desc' }, select: { actorUserId: true, payload: true } })) : [];
  const actor = moves[0]?.actorUserId ?? null, startedAgain = moves.some(m => (m.payload as { from?: string }).from === 'NOT_STARTED');
  const lines: EventLine[] = [], data: Found['data'] = {}, base = { claimCycle: s.claimCycle, round: s.round };
  let who = actor, state: 'open' | 'done' = last.kind === 'COMPLETED' ? 'done' : 'open', status = s.status;

  const clean = last.kind === 'RESET' && !s.statusId && s.claimCycle === 1;
  if (!clean && (s.round > last.round || s.processStatus === 'NOT_STARTED' || (startedAgain && last.kind !== 'RESET'))) {
    // Taken off the case and chosen again. Who did it is in the audit row of the policies.
    const chosen = await tx.auditLog.findFirst({ where: { tenantId, entityId: s.caseId, eventType: 'DOC_CASE_POLICY_ASSIGNMENT_UPDATED', createdAt: { gte: last.createdAt } }, orderBy: { createdAt: 'desc' }, select: { actorUserId: true } });
    if (!chosen?.actorUserId) return 'It starts from nothing again, but nobody is on record for choosing it again.';
    lines.push({ kind: 'RESET', claimCycle: s.claimCycle, round: last.round, from: status });
    Object.assign(data, { statusId: null, claimCycle: 1 }); base.claimCycle = 1; status = null; state = 'open'; who ??= chosen.actorUserId;
  } else if (!clean && s.claimCycle !== last.claimCycle) return `It says claim cycle ${s.claimCycle}, its history ${last.claimCycle}.`;

  if (state === 'done' && (s.processStatus !== 'COMPLETED' || later)) {
    const back = await beforeCompletion(tx, tenantId, id);
    if (back !== undefined) { data.statusId = back?.id ?? null; }
    const to = back === undefined ? status : back;
    lines.push({ kind: 'REOPENED', ...base, from: status, to }); status = to; state = 'open';
  }
  if (state === 'open' && s.processStatus === 'COMPLETED') {
    if (!s.statusChangedAt) return 'It is completed, but no day is on record.';
    lines.push({ kind: 'COMPLETED', ...base, to: status, ...resultOf(await datesThen(tx, tenantId, id, s.round, s.statusChangedAt), s.statusChangedAt) });
  }
  if (!lines.length) return null;
  if (!who) return 'It was moved, but nobody is on record for it.';
  return { selectionId: id, lines, at: s.statusChangedAt ?? new Date(), actor: who, data };
}

/** `write` false: every transaction is read-only, so the database itself refuses a change. */
export async function repairStatuses(prisma: PrismaClient, write: boolean, tenantId?: string): Promise<Repair[]> {
  const rows = await prisma.docCasePolicyComponent.findMany({
    where: { ...(tenantId && { tenantId }), deletedAt: null, OR: [{ statusEvents: { some: {} } }, { statusId: { not: null } }, { claimCycle: { not: 1 } }] },
    select: { id: true, tenantId: true, caseId: true }, orderBy: [{ tenantId: 'asc' }, { caseId: 'asc' }, { displayOrder: 'asc' }],
  });
  const out: Repair[] = [], audit = new AuditService(prisma);
  for (const r of rows) {
    await prisma.$transaction(async tx => {
      if (write) await tx.$queryRaw`SELECT id FROM "DocCase" WHERE id = ${r.caseId}::uuid AND "tenantId" = ${r.tenantId}::uuid FOR UPDATE`;
      else await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const f = await missing(tx, r.tenantId, r.id), at = { selectionId: r.id, caseId: r.caseId };
      if (!f) return;
      if (typeof f === 'string') return void out.push({ ...at, person: f });
      if (write) {
        const { statusVersion } = await tx.docCasePolicyComponent.update({ where: { id: r.id }, data: { ...f.data, statusVersion: { increment: 1 } }, select: { statusVersion: true } });
        await addStatusHistory(tx, { tenantId: r.tenantId, userId: f.actor }, r.id, statusVersion, f.at, f.lines.map(l => ({ ...l, recordedLater: true })));
        await audit.appendInTx(tx, { tenantId: r.tenantId, actorUserId: f.actor, eventType: 'COMPONENT_STATUS_HISTORY_REPAIRED', entityType: 'DocCasePolicyComponent', entityId: r.id, operation: 'UPDATE', payload: { caseId: r.caseId, selectionId: r.id, added: f.lines.map(l => l.kind), ...f.data } });
      }
      out.push({ ...at, does: f.lines.map(l => l.kind) });
    });
  }
  return out;
}

if (require.main === module) {
  void (async () => {
    const write = process.argv.includes('--write'), prisma = new PrismaClient();
    const { host, pathname } = new URL(process.env.DATABASE_URL!);
    console.log(`${write ? 'WRITING to' : 'Only reading'} ${host}${pathname}`);
    try {
      const found = await repairStatuses(prisma, write);
      for (const f of found) console.log(`case ${f.caseId}, component ${f.selectionId}: ${'person' in f ? `FOR A PERSON: ${f.person}` : f.does.join(', ')}`);
      console.log(`${found.length} found, ${write ? found.filter(f => 'does' in f).length : 0} repaired`);
    } finally { await prisma.$disconnect(); }
  })().catch(e => { console.error(e); process.exit(1); });
}
