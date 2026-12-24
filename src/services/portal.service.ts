import {
  PrismaClient,
  DocCaseStatus,
  DocEventType,
  PortalContactChangeStatus,
  PortalPhoneSource,
  Prisma,
} from '@prisma/client';
import { AuditService } from './audit.service';
import {
  ValidationError,
  ResourceNotFoundError,
  BusinessRuleViolationError,
} from '../types/exceptions';
import { caseCodeOf, fileWithCode, phoneLast4, normalisePhone } from '../domain/caseNumber';
import {
  PORTAL_AUTH,
  generateSessionToken,
  hashSessionToken,
  sessionExpiry,
  safeCompareDigits,
  isPortalAccessible,
  isPortalEligibleStatus,
  PORTAL_CLOSED_STATUSES,
  toClientDocStatus,
  type ClientDocStatus,
  progressStageFor,
  PORTAL_PROGRESS_STAGES,
} from '../domain/portal';
import type { TenantContext } from './documentation.service';

/**
 * Thrown for EVERY portal verification failure. The router maps this to one
 * fixed status and body, so callers cannot distinguish "no such case" from
 * "wrong digits" from "locked out".
 */
export class PortalVerificationFailed extends Error {
  /**
   * `locked` distinguishes a rate-limit lockout from an ordinary verification
   * failure. The router maps a locked failure to a distinct 429 so a legitimate
   * caller is not told "wrong details" when they are actually rate-limited. This
   * is safe: lockout is keyed on (caseNumber, ip) and fires regardless of whether
   * the case exists, so a 429 only reaches an ip that already made the attempts —
   * it is never a case-number oracle.
   */
  constructor(public readonly internalReason: string, public readonly locked = false) {
    super('VERIFICATION_FAILED');
    this.name = 'PortalVerificationFailed';
  }
}

export interface PortalCaseView {
  caseNumber: string;
  clientName: string;
  company: string | null;
  status: string;
  mandateStatus: 'UPLOADED' | 'PENDING';
  portalActive: boolean;
  portalActivatedAt: string;
  progressStages: Array<{ key: string; label: string; completedAt: string | null; isCurrent: boolean }>;
  documents: Array<{ id: string; name: string; status: ClientDocStatus; receivedAt: string | null }>;
  notes: Array<{ id: string; content: string; createdAt: string }>;
}

export class PortalService {
  private readonly audit: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
  }

  // ─── Verification ──────────────────────────────────────────────────────────

  /**
   * Case number + last 4 phone digits. No OTP, no SMS, no second channel.
   *
   * Every failure path throws PortalVerificationFailed with an internal reason
   * for the server log only. The reason never reaches the client.
   */
  async verify(caseNumberRaw: string, phoneDigits: string, ip: string, userAgent?: string) {
    // Tries are counted on the 8 characters that name the file, so other letters in front give no fresh tries.
    const code = caseCodeOf(caseNumberRaw);
    const caseNumber = code ?? '';
    const digits = (phoneDigits ?? '').replace(/\D/g, '');

    // Record the attempt regardless of outcome so lockout counts malformed
    // probes too — otherwise an attacker just sends garbage to reset nothing.
    const record = async (succeeded: boolean, caseId: string | null, tenantId: string | null) => {
      await this.prisma.portalAuthAttempt.create({
        data: { caseNumber, ipAddress: ip, succeeded, caseId, tenantId },
      });
    };

    if (!code || digits.length !== 4) {
      await record(false, null, null);
      throw new PortalVerificationFailed('malformed_input');
    }

    if (await this.isLockedOut(caseNumber, ip)) {
      // Do NOT record while locked: counting a locked caller's retries would keep
      // extending their own window, so the lockout could never expire under
      // continuous retry. The window stays anchored to the real failed attempts.
      throw new PortalVerificationFailed('locked_out', true);
    }

    const docCase = await this.prisma.docCase.findFirst({
      where: { OR: fileWithCode(code), deletedAt: null },
      include: { lead: { select: { firstName: true, lastName: true } } },
    });

    if (!docCase) {
      await record(false, null, null);
      throw new PortalVerificationFailed('case_not_found');
    }

    if (!isPortalAccessible({
      portalEnabledAt: docCase.portalEnabledAt,
      portalPhoneLast4: docCase.portalPhoneLast4,
      status: docCase.status,
    })) {
      await record(false, docCase.id, docCase.tenantId);
      throw new PortalVerificationFailed('portal_not_accessible');
    }

    if (!safeCompareDigits(docCase.portalPhoneLast4!, digits)) {
      await record(false, docCase.id, docCase.tenantId);
      throw new PortalVerificationFailed('digit_mismatch');
    }

    // Success — issue an opaque session. Only the hash is persisted.
    const token = generateSessionToken();
    await this.prisma.portalSession.create({
      data: {
        tenantId: docCase.tenantId,
        caseId: docCase.id,
        tokenHash: hashSessionToken(token),
        expiresAt: sessionExpiry(),
        ipAddress: ip,
        userAgent: userAgent ?? null,
      },
    });

    await record(true, docCase.id, docCase.tenantId);

    // A correct verification resets the lockout counter for this (caseNumber, ip):
    // only wrong digits can reach here falsely, and they can't (digits just matched),
    // so a legitimate client is never held behind stale failures after signing in.
    await this.prisma.portalAuthAttempt.deleteMany({
      where: { caseNumber, ipAddress: ip, succeeded: false },
    });

    return { sessionToken: token, expiresAt: sessionExpiry().toISOString() };
  }

  /** 5 failed attempts per (caseNumber, ip) inside the lockout window. */
  private async isLockedOut(caseNumber: string, ip: string): Promise<boolean> {
    const since = new Date(Date.now() - PORTAL_AUTH.LOCKOUT_MINUTES * 60_000);
    const failures = await this.prisma.portalAuthAttempt.count({
      where: { caseNumber, ipAddress: ip, succeeded: false, attemptedAt: { gte: since } },
    });
    return failures >= PORTAL_AUTH.MAX_ATTEMPTS;
  }

  /** Resolve a bearer token to a live session, or throw the generic failure. */
  async resolveSession(token: string) {
    if (!token) throw new PortalVerificationFailed('missing_token');

    const session = await this.prisma.portalSession.findUnique({
      where: { tokenHash: hashSessionToken(token) },
    });

    if (!session || session.revokedAt || session.expiresAt <= new Date())
      throw new PortalVerificationFailed('session_invalid');

    await this.prisma.portalSession.update({
      where: { id: session.id },
      data: { lastSeenAt: new Date() },
    });

    return session;
  }

  async signOut(token: string): Promise<void> {
    const hash = hashSessionToken(token);
    // updateMany, not update: a missing token must not 404 (that would confirm
    // whether a token was ever valid).
    await this.prisma.portalSession.updateMany({
      where: { tokenHash: hash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  // ─── Client-facing case view ───────────────────────────────────────────────

  /**
   * Everything the client may see, and nothing else.
   *
   * Document `status` is the 3-category client abstraction (toClientDocStatus); NOT_APPLICABLE/WAIVED
   * are dropped entirely. Explicitly excluded: internal notes, owner/assignee identity, completion
   * percentages, storage references, rejection reasons, audit history, return counts, every handoff
   * field, and any per-document verification detail.
   */
  async getCaseView(caseId: string, opts: { preview?: boolean } = {}): Promise<PortalCaseView> {
    const docCase = await this.prisma.docCase.findFirst({
      where: { id: caseId, deletedAt: null },
      include: {
        lead: { select: { firstName: true, lastName: true, company: true } },
        documents: {
          where: { clientVisible: true, deletedAt: null },
          select: { id: true, name: true, status: true, receivedAt: true },
          orderBy: { displayOrder: 'asc' },
        },
        caseNotes: {
          where: { clientVisible: true, deletedAt: null },
          select: { id: true, content: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        },
        // Mandate status is DERIVED, never a client-supplied flag: a request counts as uploaded once its
        // status reaches UPLOADED/VERIFIED or it has any upload row. Tenant+case scoped (children of this case).
        mandateRequests: { select: { status: true, _count: { select: { uploads: true } } } },
      },
    });

    if (!docCase) throw new PortalVerificationFailed('case_missing_on_view');

    // Staff preview (opts.preview) renders content regardless of client-portal activation — it exists to show
    // staff what the client WILL see, and reports portalActive so the UI can flag "not yet activated". The
    // client-facing path keeps the activation gate: a client never sees a case whose portal is not active.
    if (!opts.preview && !isPortalAccessible({
      portalEnabledAt: docCase.portalEnabledAt,
      portalPhoneLast4: docCase.portalPhoneLast4,
      status: docCase.status,
    })) {
      throw new PortalVerificationFailed('portal_deactivated_mid_session');
    }

    // When not yet activated (preview only), fall back to the case creation date for the "opened" timestamps.
    const openedAt = (docCase.portalEnabledAt ?? docCase.createdAt).toISOString();

    const currentStage = progressStageFor(docCase.status);
    const currentIdx = PORTAL_PROGRESS_STAGES.findIndex(s => s.key === currentStage);

    return {
      caseNumber: docCase.caseNumber!,
      clientName: [docCase.lead.firstName, docCase.lead.lastName].filter(Boolean).join(' '),
      company: docCase.lead.company ?? null,
      status: docCase.status,
      mandateStatus: docCase.mandateRequests.some(
        r => r.status === 'UPLOADED' || r.status === 'VERIFIED' || r._count.uploads > 0,
      ) ? 'UPLOADED' : 'PENDING',
      portalActive: docCase.portalEnabledAt != null,
      portalActivatedAt: openedAt,
      progressStages: PORTAL_PROGRESS_STAGES.map((s, i) => ({
        key: s.key,
        label: s.label,
        completedAt: i < currentIdx ? openedAt : null,
        isCurrent: i === currentIdx,
      })),
      // NOT_APPLICABLE/WAIVED map to null → dropped (nothing actionable for the client). The
      // delivered `status` is the 3-category client abstraction; reasons/storage refs stay excluded.
      documents: docCase.documents.flatMap(d => {
        const status = toClientDocStatus(d.status);
        return status === null
          ? []
          : [{ id: d.id, name: d.name, status, receivedAt: d.receivedAt?.toISOString() ?? null }];
      }),
      notes: docCase.caseNotes.map(n => ({
        id: n.id,
        content: n.content,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }

  /** Audit a staff preview of a case's client portal. Read-only; never mints a client session. */
  async recordPreviewAccess(ctx: TenantContext, caseId: string) {
    await this.audit.log({
      tenantId: ctx.tenantId,
      eventType: 'PORTAL_PREVIEW_VIEWED',
      entityType: 'DocCase',
      entityId: caseId,
      actorUserId: ctx.userId,
      operation: 'READ',
      payload: { preview: true },
    });
  }

  // ─── Publishing (staff side) ───────────────────────────────────────────────

  /**
   * Publish or unpublish a note. The first publish on a case activates its
   * portal; unpublishing the last one deactivates it again.
   */
  async setNoteVisibility(ctx: TenantContext, noteId: string, clientVisible: boolean) {
    return this.prisma.$transaction(async tx => {
      const note = await tx.docCaseNote.findFirst({
        where: { id: noteId, tenantId: ctx.tenantId, deletedAt: null },
      });
      if (!note) throw new ResourceNotFoundError();

      await tx.docCaseNote.update({
        where: { id: noteId },
        data: { clientVisible, clientVisibleAt: clientVisible ? new Date() : null },
      });

      return this.reconcilePortalActivation(tx, ctx, note.caseId, clientVisible, 'note', noteId);
    });
  }

  async setDocumentVisibility(ctx: TenantContext, documentId: string, clientVisible: boolean) {
    return this.prisma.$transaction(async tx => {
      const doc = await tx.docCaseDocument.findFirst({
        where: { id: documentId, tenantId: ctx.tenantId, deletedAt: null },
      });
      if (!doc) throw new ResourceNotFoundError();

      await tx.docCaseDocument.update({
        where: { id: documentId },
        data: { clientVisible, clientVisibleAt: clientVisible ? new Date() : null },
      });

      return this.reconcilePortalActivation(tx, ctx, doc.caseId, clientVisible, 'document', documentId);
    });
  }

  /**
   * Single place that decides whether a portal is on or off, so note and
   * document publishing can never disagree about activation state.
   */
  private async reconcilePortalActivation(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    caseId: string,
    published: boolean,
    entity: 'note' | 'document',
    entityId: string,
  ) {
    const docCase = await tx.docCase.findFirst({ where: { id: caseId, tenantId: ctx.tenantId } });
    if (!docCase) throw new ResourceNotFoundError();

    const [visibleNotes, visibleDocs] = await Promise.all([
      tx.docCaseNote.count({ where: { caseId, clientVisible: true, deletedAt: null } }),
      tx.docCaseDocument.count({ where: { caseId, clientVisible: true, deletedAt: null } }),
    ]);
    const visibleCount = visibleNotes + visibleDocs;

    // The portal is tied to a phone snapshot + a portal-eligible (non-closed) status, NOT to
    // published content: handoff/contact-change activate it, and unpublishing everything must not
    // take it dark. A publish still activates a case that isn't live yet (pre-backfill rows).
    const eligible = !!docCase.portalPhoneLast4 && isPortalEligibleStatus(docCase.status);

    if (eligible && visibleCount > 0 && !docCase.portalEnabledAt) {
      await this.enablePortalInTx(tx, {
        caseId,
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        activationType: 'AUTO',
      });
    } else if (!eligible && docCase.portalEnabledAt) {
      await this.disablePortalInTx(tx, {
        caseId,
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
      });
    }

    if (published) {
      await tx.docCase.update({
        where: { id: caseId },
        data: { lastClientVisiblePublishAt: new Date() },
      });

      await tx.docCaseEvent.create({
        data: {
          tenantId: ctx.tenantId, caseId,
          eventType: DocEventType.CLIENT_VISIBLE_PUBLISHED,
          actorUserId: ctx.userId,
          payload: { entity, entityId, visibleCount },
        },
      });
    }

    return tx.docCase.findFirstOrThrow({ where: { id: caseId } });
  }

  /**
   * Race-safe, idempotent portal enable. A single conditional updateMany
   * checks every invariant (not deleted, not already enabled, non-closed status,
   * phone set) and flips portalEnabledAt atomically — no read-then-write
   * TOCTOU window. Audits only the transition, never a no-op.
   */
  async enablePortalInTx(
    tx: Prisma.TransactionClient,
    opts: {
      caseId: string;
      tenantId: string;
      actorUserId: string;
      activationType: 'MANUAL' | 'AUTO';
    },
  ): Promise<{ alreadyEnabled: boolean; portalEnabledAt: Date }> {
    const now = new Date();

    const { count } = await tx.docCase.updateMany({
      where: {
        id: opts.caseId,
        tenantId: opts.tenantId,
        deletedAt: null,
        portalEnabledAt: null,
        status: { notIn: PORTAL_CLOSED_STATUSES },
        portalPhoneLast4: { not: null },
      },
      data: { portalEnabledAt: now },
    });

    if (count === 1) {
      const eventType = opts.activationType === 'MANUAL' ? 'PORTAL_ACTIVATED' : 'PORTAL_AUTO_ACTIVATED';
      await this.audit.appendInTx(tx, {
        tenantId: opts.tenantId,
        eventType,
        entityType: 'DocCase',
        entityId: opts.caseId,
        actorUserId: opts.actorUserId,
        operation: 'UPDATE',
        payload: { caseId: opts.caseId, activationType: opts.activationType },
      });
      return { alreadyEnabled: false, portalEnabledAt: now };
    }

    // Already enabled or conditions not met — check which.
    const existing = await tx.docCase.findFirst({
      where: { id: opts.caseId, tenantId: opts.tenantId, deletedAt: null },
      select: { portalEnabledAt: true },
    });

    if (existing?.portalEnabledAt) {
      return { alreadyEnabled: true, portalEnabledAt: existing.portalEnabledAt };
    }

    // Conditions not met (wrong status, no phone, etc.) — return as already
    // enabled to avoid throwing on the auto-activation path. The manual path
    // (activatePortal) re-checks the specific condition itself.
    return { alreadyEnabled: true, portalEnabledAt: now };
  }

  /**
   * Race-safe, idempotent portal disable. Clears portalEnabledAt only if it
   * was set, then revokes every live session — a client mid-session must not
   * keep reading a case that was just unpublished/disabled.
   */
  async disablePortalInTx(
    tx: Prisma.TransactionClient,
    opts: {
      caseId: string;
      tenantId: string;
      actorUserId: string;
    },
  ): Promise<{ alreadyDisabled: boolean }> {
    const { count } = await tx.docCase.updateMany({
      where: {
        id: opts.caseId,
        tenantId: opts.tenantId,
        deletedAt: null,
        portalEnabledAt: { not: null },
      },
      data: { portalEnabledAt: null },
    });

    if (count === 0) return { alreadyDisabled: true };

    await tx.portalSession.updateMany({
      where: { caseId: opts.caseId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.audit.appendInTx(tx, {
      tenantId: opts.tenantId,
      eventType: 'PORTAL_DEACTIVATED',
      entityType: 'DocCase',
      entityId: opts.caseId,
      actorUserId: opts.actorUserId,
      operation: 'UPDATE',
      payload: { caseId: opts.caseId },
    });

    return { alreadyDisabled: false };
  }

  // ─── Portal contact change (manager-gated) ─────────────────────────────────

  async requestContactChange(ctx: TenantContext, caseId: string, newPhone: string, reason: string) {
    if (normalisePhone(newPhone ?? '').length < 10)
      throw new ValidationError('A valid phone number is required.');
    if (!reason?.trim())
      throw new ValidationError('A reason is required.');

    const docCase = await this.prisma.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (!docCase) throw new ResourceNotFoundError();

    const pending = await this.prisma.portalContactChangeRequest.findFirst({
      where: { caseId, status: PortalContactChangeStatus.PENDING },
    });
    if (pending)
      throw new BusinessRuleViolationError('A contact change request is already pending for this case.');

    const request = await this.prisma.portalContactChangeRequest.create({
      data: {
        tenantId: ctx.tenantId, caseId, newPhone: newPhone.trim(),
        reason: reason.trim(), requestedBy: ctx.userId,
      },
    });

    await this.audit.log({
      tenantId: ctx.tenantId, eventType: 'PORTAL_CONTACT_CHANGE_REQUESTED',
      entityType: 'PortalContactChangeRequest', entityId: request.id,
      actorUserId: ctx.userId, operation: 'CREATE',
      payload: { caseId, reason: reason.trim() },
    });

    return request;
  }

  /**
   * Approval swaps the portal phone AND revokes every live session for the case.
   * Both happen in one transaction: a changed contact with a surviving session
   * would leave the previous holder authenticated.
   */
  async approveContactChange(ctx: TenantContext, requestId: string) {
    return this.prisma.$transaction(async tx => {
      const request = await tx.portalContactChangeRequest.findFirst({
        where: { id: requestId, tenantId: ctx.tenantId },
      });
      if (!request) throw new ResourceNotFoundError();
      if (request.status !== PortalContactChangeStatus.PENDING)
        throw new BusinessRuleViolationError('This request has already been resolved.');
      if (request.requestedBy === ctx.userId)
        throw new BusinessRuleViolationError('A contact change cannot be approved by its requester.');

      const now = new Date();

      await tx.portalContactChangeRequest.update({
        where: { id: requestId },
        data: { status: PortalContactChangeStatus.APPROVED, approvedBy: ctx.userId, resolvedAt: now },
      });

      await tx.docCase.update({
        where: { id: request.caseId },
        data: {
          portalPhoneSnapshot: request.newPhone,
          portalPhoneLast4: phoneLast4(request.newPhone),
          portalPhoneSource: PortalPhoneSource.NOMINATED_OVERRIDE,
          lastInternalChangeAt: now,
        },
      });

      const revoked = await tx.portalSession.updateMany({
        where: { caseId: request.caseId, revokedAt: null },
        data: { revokedAt: now },
      });

      // A phone snapshot now exists, so the portal goes live (no-op if already live, closed, or deleted).
      await this.enablePortalInTx(tx, {
        caseId: request.caseId,
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        activationType: 'AUTO',
      });

      await tx.docCaseEvent.create({
        data: {
          tenantId: ctx.tenantId, caseId: request.caseId,
          eventType: DocEventType.PORTAL_CONTACT_CHANGE_APPROVED,
          actorUserId: ctx.userId,
          payload: { requestId, sessionsRevoked: revoked.count },
        },
      });

      // In-tx append: the activation above may already hold this tenant's audit advisory lock in
      // this transaction, so an own-transaction audit.log() here would wait on it forever.
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, eventType: 'PORTAL_CONTACT_CHANGE_APPROVED',
        entityType: 'PortalContactChangeRequest', entityId: requestId,
        actorUserId: ctx.userId, operation: 'UPDATE',
        payload: { caseId: request.caseId, sessionsRevoked: revoked.count },
      });

      return { requestId, sessionsRevoked: revoked.count };
    });
  }

  async rejectContactChange(ctx: TenantContext, requestId: string) {
    const request = await this.prisma.portalContactChangeRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId },
    });
    if (!request) throw new ResourceNotFoundError();
    if (request.status !== PortalContactChangeStatus.PENDING)
      throw new BusinessRuleViolationError('This request has already been resolved.');

    return this.prisma.portalContactChangeRequest.update({
      where: { id: requestId },
      data: { status: PortalContactChangeStatus.REJECTED, approvedBy: ctx.userId, resolvedAt: new Date() },
    });
  }

  /** Staff-initiated revocation of every live session on a case. */
  async revokeSessions(ctx: TenantContext, caseId: string) {
    const docCase = await this.prisma.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (!docCase) throw new ResourceNotFoundError();

    const revoked = await this.prisma.portalSession.updateMany({
      where: { caseId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.audit.log({
      tenantId: ctx.tenantId, eventType: 'PORTAL_SESSION_REVOKED', entityType: 'DocCase',
      entityId: caseId, actorUserId: ctx.userId, operation: 'UPDATE',
      payload: { sessionsRevoked: revoked.count },
    });

    return { sessionsRevoked: revoked.count };
  }

  /**
   * Manual (staff-initiated) portal activation. Delegates the race-safe,
   * idempotent update + audit to enablePortalInTx, then diagnoses which
   * invariant blocked activation when it didn't happen.
   */
  async activatePortal(ctx: TenantContext, caseId: string) {
    return this.prisma.$transaction(async (tx) => {
      const result = await this.enablePortalInTx(tx, {
        caseId,
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        activationType: 'MANUAL',
      });

      if (!result.alreadyEnabled) {
        return { caseId, portalEnabledAt: result.portalEnabledAt.toISOString(), alreadyEnabled: false };
      }

      // Either truly already enabled, or conditions weren't met — figure out which.
      const docCase = await tx.docCase.findFirst({
        where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true, status: true, portalEnabledAt: true, portalPhoneLast4: true },
      });

      if (!docCase) throw new ResourceNotFoundError();

      // Already enabled — idempotent success, no duplicate audit
      if (docCase.portalEnabledAt) {
        return { caseId, portalEnabledAt: docCase.portalEnabledAt.toISOString(), alreadyEnabled: true };
      }

      // Closed/cancelled status — not portal-eligible
      if (!isPortalEligibleStatus(docCase.status)) {
        throw new BusinessRuleViolationError(`Case must not be closed or cancelled to activate portal (current: ${docCase.status}).`);
      }

      // No phone
      if (!docCase.portalPhoneLast4) {
        throw new ValidationError('Case has no portal phone number set. Cannot activate portal.');
      }

      // Should not reach here, but fail safe
      throw new BusinessRuleViolationError('Portal activation conditions not met.');
    }, { maxWait: 5000, timeout: 15000 });
  }

  /** Active session count per case — powers the Client Portal settings panel. */
  async activeSessionStats(ctx: TenantContext) {
    const now = new Date();
    const [activeSessions, failures24h] = await Promise.all([
      this.prisma.portalSession.count({
        where: { tenantId: ctx.tenantId, revokedAt: null, expiresAt: { gt: now } },
      }),
      this.prisma.portalAuthAttempt.count({
        where: {
          tenantId: ctx.tenantId, succeeded: false,
          attemptedAt: { gte: new Date(now.getTime() - 24 * 3_600_000) },
        },
      }),
    ]);
    return { activeSessions, failures24h };
  }
}
