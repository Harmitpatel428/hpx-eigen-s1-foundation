import { DocEventType, Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import { DocumentService } from './document.service';
import type { TenantContext } from './documentation.service';
import { addHistory, asJson, HistoryLine, NOT_ON, readDay, readNew, readText, wrong } from './component-deadline.service';
import { asksToStop, Before, clientOf, HoldRow, holdViews, keepHolders, loadHolds, loadNames, loadStandIns, NO_REQUEST, Recorded, recordActs, stopAnswererOf, waitsForCheck } from './component-holder.service';
import { ProcessComponentService, requireNotFiled } from './process-component.service';
import { toKey } from './case-planning.dates';
import { actualError, filedLate } from '../domain/deadline';
import { checkBy, indiaDay, secondPerson, stopAnswerer } from '../domain/holder';
import { today as indiaToday } from '../domain/billing';
import { AuthorizationError, BusinessRuleViolationError, ConflictError, ResourceNotFoundError, ValidationError } from '../types/exceptions';
import { componentAssigneeWhere } from '../utils/process-eligibility.helper';
import { handedToProcessWhere } from '../utils/process-case-visibility.helper';

/**
 * How a component ends once a firm has deadlines on: one person enters the government's number with a proof, another
 * checks it. The proof lies in the file store and its details on the filing; it is not one of the case's documents,
 * so nobody can replace or delete it. Or it will not be filed: one person asks to stop it, another agrees.
 */
type Tx = Prisma.TransactionClient;
type May = { viewAll: boolean; documentation: boolean };
type Body = Record<string, unknown>;
type Line = Pick<HistoryLine, 'kind' | 'payload'>;

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
/** The same number, however it was typed. */
const numberKey = (number: string) => number.replace(/\s+/g, '').toUpperCase();

export class ComponentFilingService {
  private readonly audit: AuditService;
  private readonly files: DocumentService;
  private readonly components: ProcessComponentService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
    this.files = new DocumentService(prisma);
    this.components = new ProcessComponentService(prisma);
  }

  /** The assignee, or who sees every case; the component is dated, open and not filed yet. */
  private async readyToFile(tx: Tx, ctx: TenantContext, selectionId: string, may: May) {
    if (!may.viewAll) await this.components.requireAssignee(tx, ctx, selectionId);
    const found = await this.components.openComponent(tx, ctx, selectionId, may.viewAll && may.documentation);
    if (!may.viewAll) await this.components.requireMine(tx, ctx, found.row);
    if (waitsForCheck(found.row)) throw new ConflictError();
    if (!found.row.actualDate) throw new BusinessRuleViolationError('Enter the Actual Date first.');
    return found;
  }

  async uploadUrl(ctx: TenantContext, selectionId: string, body: Body, may: May) {
    const { docCase } = await this.prisma.$transaction(tx => this.readyToFile(tx, ctx, selectionId, may));
    const { contentType, fileSizeBytes } = body, fileName = readText(body.fileName, 'proof', 'Add the proof.', 255);
    if (typeof contentType !== 'string') throw new ValidationError('contentType must be text.');
    if (typeof fileSizeBytes !== 'number' || !Number.isInteger(fileSizeBytes) || fileSizeBytes < 1) throw new ValidationError('fileSizeBytes must be a whole number.');
    return this.files.proofUploadUrl(ctx, docCase.id, { fileName, contentType, fileSizeBytes });
  }

  /** The proof is checked and stored before any lock is taken; then the filing, its history and its checker in one save. */
  async file(ctx: TenantContext, selectionId: string, body: Body, may: May): Promise<{ filingId: string; holderName: string | null }> {
    const { uploadId } = body;
    if (isId(uploadId)) {
      const again = await this.sameUpload(ctx, selectionId, uploadId.toLowerCase(), may);
      if (again) return again;
    }
    const { docCase } = await this.prisma.$transaction(tx => this.readyToFile(tx, ctx, selectionId, may));
    const number = readText(body.number, 'number', 'Type the reference number.', 100), filedOn = readDay(body.filedOn, 'filedOn', 'Choose the day it was filed.');
    const today = indiaToday(new Date());
    if (filedOn > today) throw wrong('filedOn', 'This day has not come yet.');
    if (actualError(filedOn, today)) throw wrong('filedOn', 'Check the year.');
    if (!isId(uploadId)) throw wrong('proof', 'Add the proof.');
    const fileName = readText(body.fileName, 'proof', 'Add the proof.', 255), upload = uploadId.toLowerCase();
    try {
      const { file, settle } = await this.files.storeProof(ctx, docCase.id, upload, fileName);
      try {
        const saved = await this.prisma.$transaction(tx => this.saveFiling(tx, ctx, selectionId, may, { number, filedOn, file }));
        await settle(true);
        return saved;
      } catch (err) {
        // The save may have worked with only its answer lost: the copy goes only when it is certain that no filing has it.
        const unused = await this.prisma.componentFiling.findFirst({ where: { tenantId: ctx.tenantId, storageKey: file.storageKey }, select: { id: true } }).then(f => !f, () => false);
        if (unused) await settle(false);
        throw err;
      }
    } catch (err) {
      // Pressed twice: the other request saved it.
      const again = await this.sameUpload(ctx, selectionId, upload, may);
      if (again) return again;
      throw err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? new ConflictError() : err;
    }
  }

  private async sameUpload(ctx: TenantContext, selectionId: string, uploadId: string, may: May) {
    const f = await this.prisma.componentFiling.findFirst({ where: { uploadId, tenantId: ctx.tenantId, selectionId, filedBy: ctx.userId }, select: { id: true } });
    return f && { filingId: f.id, holderName: (await holdViews(this.prisma, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll: may.viewAll }))[selectionId]?.holderName ?? null };
  }

  private async saveFiling(tx: Tx, ctx: TenantContext, selectionId: string, may: May, filing: { number: string; filedOn: Date; file: Awaited<ReturnType<DocumentService['storeProof']>>['file'] }) {
    const { docCase, before, row } = await this.readyToFile(tx, ctx, selectionId, may), { number, filedOn, file } = filing;
    const { id: filingId } = await tx.componentFiling.create({
      data: { tenantId: ctx.tenantId, selectionId, round: row.round, number, numberKey: numberKey(number), filedOn, filedBy: ctx.userId, filedAt: before.now, ...file }, select: { id: true },
    });
    await tx.componentStop.updateMany({ where: { tenantId: ctx.tenantId, selectionId, endedAt: null }, data: { endedAt: before.now } }); // nothing may stand in the way of a filing
    await this.setStatus(tx, ctx, before, row, 'IN_PROGRESS', 'file');
    await this.record(tx, ctx, before, row, docCase, 'COMPONENT_FILING_ENTERED', {
      kind: 'FILED', payload: { number, filedOn: toKey(filedOn), file: file.originalFilename, checksum: file.checksum, filingId },
    }, { act: { kind: 'FILE', by: ctx.userId, at: before.now }, patch: { ...NO_REQUEST, stepText: null, stepOn: null } });
    return { filingId, holderName: (await holdViews(tx, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll: may.viewAll }, before.now))[selectionId]!.holderName };
  }

  /** Right: Completed. Wrong: back to what its dates say, and its assignee is asked anew. Never by who filed it. */
  async check(ctx: TenantContext, selectionId: string, body: Body, may: May): Promise<{ right: boolean; holderName: string | null }> {
    return this.prisma.$transaction(async tx => {
      if (!may.viewAll) throw new AuthorizationError();
      const { docCase, before, row } = await this.components.reach(tx, ctx, selectionId, may.documentation);
      if (!isId(body.filingId) || typeof body.right !== 'boolean') throw new ValidationError('Send the filing and whether it is right.');
      const id = body.filingId.toLowerCase(), filing = await tx.componentFiling.findFirst({ where: { id, tenantId: ctx.tenantId, selectionId } });
      if (!filing) throw new ResourceNotFoundError();
      if (filing.filedBy === ctx.userId) throw new AuthorizationError();
      if (filing.checkedBy || row.filingId !== id || !row.open) throw new ConflictError();

      const why = body.right ? null : readText(body.wrong, 'wrong', 'Say what is wrong first. The person who filed it will read it.');
      await tx.componentFiling.update({ where: { id }, data: { checkedBy: ctx.userId, checkedAt: before.now, wrong: why } });
      const by = { by: ctx.userId, at: before.now }, { number } = filing;
      if (why === null) {
        await this.setStatus(tx, ctx, before, row, 'COMPLETED', 'check');
        await this.record(tx, ctx, before, row, docCase, 'COMPONENT_FILING_CHECKED', { kind: 'CHECKED', payload: { number, late: filedLate(filing.filedOn, row.actualDate!) } }, { act: { kind: 'ANSWER', ...by } });
      } else {
        const to = row.facts.chain[0], anew = { stepText: null, stepOn: null, acceptedAt: to === ctx.userId ? before.now : null };
        await this.record(tx, ctx, before, row, docCase, 'COMPONENT_FILING_SENT_BACK', { kind: 'SENT_BACK', payload: { number, reason: why } }, { act: to ? { kind: 'GIVE', to, ...by } : { kind: 'ANSWER', ...by }, patch: anew });
      }
      return { right: why === null, holderName: (await holdViews(tx, ctx.tenantId, [selectionId], { userId: ctx.userId, viewAll: true }, before.now))[selectionId]?.holderName ?? null };
    });
  }

  /** "Will not be filed." It changes nothing until somebody else agrees; the clock runs. */
  async askToStop(ctx: TenantContext, selectionId: string, body: Body, may: May): Promise<{ stopId: string; answererName: string | null }> {
    return this.prisma.$transaction(async tx => {
      const { docCase, before, row } = await this.components.openComponent(tx, ctx, selectionId, may.viewAll && may.documentation);
      requireNotFiled(row);
      if (asksToStop(row)) throw new ConflictError();
      const reason = readText(body.reason, 'reason', 'Say why it will not be filed.');
      const { id: stopId } = await tx.componentStop.create({ data: { tenantId: ctx.tenantId, selectionId, round: row.round, reason, askedBy: ctx.userId, askedAt: before.now }, select: { id: true } });
      await this.record(tx, ctx, before, row, docCase, 'COMPONENT_STOP_ASKED', { kind: 'STOP_ASKED', payload: { reason } }, null);
      // It answers a request for more days, and a next step chosen before it does not decide it on the daily list.
      await tx.componentHold.updateMany({ where: { tenantId: ctx.tenantId, selectionId }, data: { ...NO_REQUEST, stepOn: null } });
      const who = stopAnswerer(row.facts, ctx.userId, before.now, before.now, before.standIns.cal);
      return { stopId, answererName: (who && (await loadNames(tx, ctx.tenantId, [who])).get(who)) || null };
    });
  }

  /** Agreed: stopped, both names in the history. Not agreed: it stays open, with the reason. Never by who asked. */
  async answerStop(ctx: TenantContext, selectionId: string, body: Body, may: May): Promise<{ stopped: boolean }> {
    return this.prisma.$transaction(async tx => {
      if (!may.viewAll) throw new AuthorizationError();
      const { docCase, before, row } = await this.components.reach(tx, ctx, selectionId, may.documentation);
      if (!isId(body.stopId) || typeof body.agree !== 'boolean') throw new ValidationError('Send the request and whether you agree.');
      const id = body.stopId.toLowerCase(), stop = await tx.componentStop.findFirst({ where: { id, tenantId: ctx.tenantId, selectionId } });
      if (!stop) throw new ResourceNotFoundError();
      if (stop.askedBy === ctx.userId) throw new AuthorizationError();
      if (stop.endedAt || !row.open) throw new ConflictError();

      const refusal = body.agree ? null : readText(body.refusal, 'refusal', 'Say why first. The person who asked will read it.');
      await tx.componentStop.update({ where: { id }, data: { answeredBy: ctx.userId, endedAt: before.now, refusal } });
      if (refusal === null) await tx.docCasePolicyComponent.update({ where: { id: selectionId }, data: { stoppedAt: before.now } });
      const act: Recorded = { act: { kind: 'ANSWER', by: ctx.userId, at: before.now } };
      await this.record(tx, ctx, before, row, docCase, refusal === null ? 'COMPONENT_STOP_AGREED' : 'COMPONENT_STOP_REFUSED', refusal === null ? { kind: 'STOP_AGREED', payload: { reason: stop.reason } } : { kind: 'STOP_REFUSED', payload: { reason: refusal } }, act);
      return { stopped: refusal === null };
    });
  }

  /**
   * A new government date on something finished: the next round, for the same person, asked anew. The round before keeps
   * its dates, filing and history. A case that Process had completed is being processed again.
   */
  async newRound(ctx: TenantContext, selectionId: string, body: Body, may: May): Promise<{ round: number; holderName: string | null }> {
    return this.prisma.$transaction(async tx => {
      const { docCase, before, row } = await this.components.reach(tx, ctx, selectionId, may.viewAll && may.documentation, true), { now, standIns: s } = before, { tenantId, userId } = ctx;
      if (!Number.isInteger(body.round)) throw new ValidationError('round must be a whole number.');
      if (body.round !== row.round) throw new ConflictError(); // somebody else started it
      if (row.open) throw new BusinessRuleViolationError('This component is still open. Change its dates instead.');
      if (['CLOSED', 'CANCELLED', 'CLOSED_NO_DOCS'].includes(docCase.status) || !(row.stoppedAt || row.processStatus === 'COMPLETED')) throw new BusinessRuleViolationError('Open the case again first.');
      if (!(await tx.docCase.count({ where: { id: docCase.id, tenantId, deletedAt: null, lead: { deletedAt: null } } }))) throw new BusinessRuleViolationError('Restore the client first.');
      const dates = readNew(body, indiaToday(now), s.cal, s.safety), round = row.round + 1;

      // Around it, because the case may come back to life and other components with it.
      await keepHolders(tx, ctx, { caseIds: [docCase.id] }, async () => {
        if (docCase.processHandoffState === 'COMPLETED') await this.reopenCase(tx, ctx, docCase, selectionId);
        await tx.componentDeadline.updateMany({ where: { tenantId, selectionId, closedAt: null }, data: { closedAt: now } });
        await tx.componentDeadline.create({ data: { tenantId, selectionId, round, setBy: userId, setAt: now, ...dates } });
        await tx.docCasePolicyComponent.update({
          where: { id: selectionId }, data: { round, processStatus: 'NOT_STARTED', statusChangedAt: now, stoppedAt: null, ...(row.assignedTo ? { assignedAt: now, assignedBy: userId } : {}) },
        });
      }, now);
      if (row.assignedTo === userId) await tx.componentHold.updateMany({ where: { tenantId, selectionId, holderId: userId }, data: { acceptedAt: now, answerBy: null } });

      const payload = asJson(dates);
      await addHistory(tx, ctx, [{ selectionId, round, kind: 'NEW_ROUND', payload }], now);
      await this.audit.appendInTx(tx, {
        tenantId, actorUserId: userId, eventType: 'COMPONENT_NEW_ROUND', operation: 'UPDATE', entityType: 'DocCase', entityId: docCase.id,
        payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId, round, ...payload },
      });
      return { round, holderName: (await holdViews(tx, tenantId, [selectionId], { userId, viewAll: true }, now))[selectionId]?.holderName ?? null };
    });
  }

  /** The day it was completed leaves the case, so it leaves the completed numbers; the case history keeps it. */
  private async reopenCase(tx: Tx, ctx: TenantContext, docCase: { id: string; caseNumber: string | null }, selectionId: string) {
    const { processCompletedAt } = await tx.docCase.findFirstOrThrow({ where: { id: docCase.id, tenantId: ctx.tenantId }, select: { processCompletedAt: true } });
    const payload = { selectionId, completedAt: processCompletedAt && processCompletedAt.toISOString() };
    await tx.docCase.update({ where: { id: docCase.id }, data: { processHandoffState: 'ACCEPTED', processCompletedAt: null, processCompletedBy: null } });
    await tx.docCaseEvent.create({ data: { tenantId: ctx.tenantId, caseId: docCase.id, eventType: DocEventType.PROCESS_CASE_REOPENED, actorUserId: ctx.userId, payload } });
    await this.audit.appendInTx(tx, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType: 'PROCESS_CASE_REOPENED', operation: 'UPDATE', entityType: 'DocCase', entityId: docCase.id, payload: { caseNumber: docCase.caseNumber, ...payload },
    });
  }

  /** The history line, the activity log and the Holder of one act. */
  private async record(tx: Tx, ctx: TenantContext, before: Before, row: HoldRow, docCase: { id: string; caseNumber: string | null }, eventType: string, line: Line, done: Recorded) {
    await addHistory(tx, ctx, [{ selectionId: row.id, round: row.round, ...line }], before.now);
    await this.audit.appendInTx(tx, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, eventType, operation: 'UPDATE', entityType: 'DocCase', entityId: docCase.id,
      payload: { caseId: docCase.id, caseNumber: docCase.caseNumber, selectionId: row.id, ...line.payload },
    });
    await recordActs(tx, ctx, before, new Map([[row.id, done]]));
  }

  private async setStatus(tx: Tx, ctx: TenantContext, before: Before, row: HoldRow, to: 'IN_PROGRESS' | 'COMPLETED', action: string) {
    if (row.processStatus === to) return;
    await tx.docCasePolicyComponent.update({ where: { id: row.id }, data: { processStatus: to, statusChangedAt: before.now } });
    await tx.docCaseEvent.create({
      data: { tenantId: ctx.tenantId, caseId: row.caseId, eventType: DocEventType.PROCESS_COMPONENT_STATUS_CHANGED, actorUserId: ctx.userId, payload: { selectionId: row.id, from: row.processStatus, to, action } },
    });
  }

  /** What the windows show: who will be the second person and until when, the filing to check, a number used before. Reads only. */
  async closing(ctx: TenantContext, selectionId: string, number: string | undefined, may: May, now = new Date()) {
    const { tenantId, userId } = ctx;
    const seen = await this.prisma.docCasePolicyComponent.findFirst({
      where: {
        id: selectionId, tenantId, deletedAt: null, ...(may.viewAll ? {} : { assignedTo: userId }),
        policyAssignment: { deletedAt: null, case: { deletedAt: null, ...(may.viewAll && may.documentation ? {} : { AND: [handedToProcessWhere] }) } },
      },
      select: { id: true },
    });
    if (!seen || (!may.viewAll && !(await this.prisma.user.count({ where: { id: userId, ...componentAssigneeWhere(tenantId) } })))) throw new ResourceNotFoundError();
    const s = await loadStandIns(this.prisma, tenantId);
    if (!s) throw new BusinessRuleViolationError(NOT_ON);
    const [[row], usedOn] = await Promise.all([loadHolds(this.prisma, tenantId, s, [selectionId], now), this.usedOn(ctx, selectionId, number, may)]);
    const r = row!, second = r.hold && secondPerson(r.facts, r.hold.passedOver, userId, now, s.cal);
    const agrees = r.hold && (stopAnswererOf(r, s, now) ?? stopAnswerer(r.facts, userId, now, now, s.cal));
    const names = await loadNames(this.prisma, tenantId, [second, agrees, r.filedBy, r.stopBy]);
    return {
      secondName: (second && names.get(second)) || null,
      checkBy: toKey(indiaDay(new Date(checkBy(r.facts, now, s.cal).getTime() - 1))),
      filing: waitsForCheck(r) ? { id: r.filingId!, number: r.number!, filedOn: toKey(r.filedOn!), byName: names.get(r.filedBy!) ?? null, mine: r.filedBy === userId, file: r.proofName! } : null,
      agreesName: (agrees && names.get(agrees)) || null,
      stop: asksToStop(r) && may.viewAll ? { id: r.stopId!, reason: r.stopReason!, byName: names.get(r.stopBy!) ?? null, mine: r.stopBy === userId } : null,
      usedOn,
    };
  }

  /** Another component with the same number. Its name only to who may open that case: staff learn nothing about other clients. */
  private async usedOn({ tenantId }: TenantContext, selectionId: string, number: string | undefined, may: May) {
    const key = numberKey(number ?? '').slice(0, 100);
    if (!key) return null;
    const same = { tenantId, numberKey: key, wrong: null, selectionId: { not: selectionId } };
    const visible = may.viewAll && await this.prisma.componentFiling.findFirst({
      where: { ...same, selection: { policyAssignment: { case: { deletedAt: null, lead: { deletedAt: null }, ...(may.documentation ? {} : { AND: [handedToProcessWhere] }) } } } },
      orderBy: { filedAt: 'desc' },
      select: { selection: { select: { component: { select: { name: true } }, policyAssignment: { select: { case: { select: { lead: { select: { firstName: true, lastName: true, company: true } } } } } } } } },
    });
    if (visible) {
      const { component, policyAssignment: { case: { lead } } } = visible.selection;
      return { componentName: component.name, clientName: clientOf(lead) };
    }
    return (await this.prisma.componentFiling.count({ where: same })) ? 'OTHER' as const : null;
  }

  /** The stored proof, for the one way files leave the server: who sees every case, who filed it, and who has the component now. */
  async proof({ tenantId, userId }: TenantContext, filingId: string, may: May) {
    const f = await this.prisma.componentFiling.findFirst({
      where: {
        id: filingId, tenantId, selection: { policyAssignment: { case: { deletedAt: null, lead: { deletedAt: null } } } },
        OR: [
          { filedBy: userId },
          may.viewAll
            ? { selection: { policyAssignment: { case: may.documentation ? {} : handedToProcessWhere } } }
            : { selection: { deletedAt: null, assignedTo: userId, assignee: componentAssigneeWhere(tenantId) } },
        ],
      },
      select: { storageKey: true, originalFilename: true, mimeType: true, sizeBytes: true },
    });
    if (!f) throw new ResourceNotFoundError();
    return f;
  }
}
