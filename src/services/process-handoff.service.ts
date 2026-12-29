import { caseOwnerWhere, componentAssigneeWhere, holdsPermissionWhere } from '../utils/process-eligibility.helper';
import {
  PrismaClient,
  DocCaseStatus,
  DocEventType,
  ProcessHandoffState,
  ProcessReturnReason,
  NotificationType,
  UserStatus,
  CaseTypeStatus,
  ProcessRequirementStatus,
  Prisma,
} from '@prisma/client';
import { AuditService } from './audit.service';
import { NotificationService } from './notification.service';
import { CaseTimelineService } from './case-timeline.service';
import {
  ValidationError,
  ResourceNotFoundError,
  BusinessRuleViolationError,
  DuplicateResourceError,
  ConflictError,
} from '../types/exceptions';
import { canTransition, checkReturnReason, precondition } from '../domain/process-handoff';
import { caseCodeOf, fileWithCode } from '../domain/caseNumber';
import { processCaseVisibilityWhere, handedToProcessWhere, PROCESS_QUEUE_STATUSES } from '../utils/process-case-visibility.helper';
import { COMPONENT_SOURCES_INCLUDE, POLICY_ASSIGNMENTS_INCLUDE, shapeDocuments, loadShapedPolicyAssignments } from '../utils/policy-assignment-shape';
import { resolveProcessRecipients } from '../utils/process-notify.helper';
import type { TenantContext } from './documentation.service';
import { caseDeadlines, deadlinesOn } from './component-deadline.service';
import { extras, keepHolders, loadBoard, loadStandIns, recordActs, settleBefore } from './component-holder.service';
import { nearestDates } from './deadline-check.service';

/**
 * Process queue filter vocabulary shared with the frontend pills. These map 1:1 to the
 * KPI counts — NOT raw DocCaseStatus values. `overdue` is a cross-cutting predicate over
 * the (non-terminal) Process queue, not a status.
 */
export type ProcessBucket = 'incoming' | 'processing' | 'completed' | 'returned' | 'overdue';

/** What each bucket means, inside PROCESS_QUEUE_STATUSES. The list and the dashboard both use it. */
const bucketWhere = (bucket: ProcessBucket): Prisma.DocCaseWhereInput => ({
  incoming:   { status: DocCaseStatus.PENDING_PROCESS_REVIEW },
  processing: { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: { not: ProcessHandoffState.COMPLETED } },
  completed:  { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.COMPLETED },
  returned:   { status: DocCaseStatus.RETURNED_TO_DOCUMENTATION },
  overdue:    { dueDate: { lt: new Date() } },
}[bucket]);

/** FE-facing assignee shape (matches the frontend DocCase.assignedUser; never leaks full email). */
type AssigneeUser = { id: string; firstName: string | null; lastName: string | null; emailHandle: string | null };
const nameOf = (u: { firstName: string | null; lastName: string | null; email: string }) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email;

function assigneeShape(
  u?: { id: string; firstName: string | null; lastName: string | null; email: string } | null,
): AssigneeUser | null {
  if (!u) return null;
  return { id: u.id, firstName: u.firstName, lastName: u.lastName, emailHandle: u.email ? u.email.split('@')[0] : null };
}

/** More clients than this under one search: too many to list by ID, so the database compares the names itself. */
const MANY_NAMES = 2000;

/**
 * Process-side of the Documentation → Process handover (Option B).
 * Mirrors handoff.service.ts (the Sales→Doc inbound side). Pure state rules live
 * in src/domain/process-handoff.ts; this service owns the DB writes, audit and
 * events. Every mutation is a preconditioned updateMany whose WHERE is the
 * domain `precondition(action)` — a 0-row result is a lost race → ConflictError.
 */
export class ProcessHandoffService {
  private readonly audit: AuditService;
  private readonly notifications: NotificationService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
    this.notifications = new NotificationService(prisma);
  }

  /** Process accepts a pending case → Process-owned (TRANSFERRED_TO_PROCESS). */
  async accept(ctx: TenantContext, caseId: string) {
    return this.prisma.$transaction((tx) => keepHolders(tx, ctx, { caseIds: [caseId] }, async () => {
      const docCase = await this.load(tx, ctx, caseId);

      const check = canTransition('ACCEPT', docCase.status, docCase.processHandoffState);
      if (!check.allowed) throw new BusinessRuleViolationError(check.reason);

      const now = new Date();
      const pre = precondition('ACCEPT');
      const result = await tx.docCase.updateMany({
        where: {
          id: caseId, tenantId: ctx.tenantId, deletedAt: null,
          status: { in: pre.status }, processHandoffState: { in: pre.processHandoffState },
        },
        data: {
          status:              DocCaseStatus.TRANSFERRED_TO_PROCESS,
          processHandoffState: ProcessHandoffState.ACCEPTED,
          processAcceptedAt:   now,
          processAcceptedBy:   ctx.userId,
          processAssignedTo:   docCase.processAssignedTo ?? ctx.userId,
        },
      });
      if (result.count === 0) throw new ConflictError();

      await this.event(tx, ctx, caseId, DocEventType.PROCESS_HANDOFF_ACCEPTED, {});
      // In-transaction audit (design §H): the hash-chain append shares the state-change tx.
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_HANDOFF_ACCEPTED', entityType: 'DocCase', entityId: caseId,
        operation: 'UPDATE', payload: { caseNumber: docCase.caseNumber, processAssignedTo: docCase.processAssignedTo ?? ctx.userId },
      });
      return tx.docCase.findFirst({ where: { id: caseId }, include: { lead: true, preset: true } });
    }));
  }

  /**
   * Process marks its work complete. The case stays TRANSFERRED_TO_PROCESS (Process-owned,
   * NOT closed — explicit closure is a separate staff action); only processHandoffState flips
   * ACCEPTED → COMPLETED with processCompletedAt/By stamped. Manager-gated at the route.
   * ponytail: no un-complete flow yet — a mis-complete is undone only by closing/reopening the
   * case. Add a REOPEN action (COMPLETED → ACCEPTED, clear timestamps) if that corner is hit.
   */
  async complete(ctx: TenantContext, caseId: string) {
    return this.prisma.$transaction((tx) => keepHolders(tx, ctx, { caseIds: [caseId] }, async () => {
      const docCase = await this.load(tx, ctx, caseId);

      const check = canTransition('COMPLETE', docCase.status, docCase.processHandoffState);
      if (!check.allowed) throw new BusinessRuleViolationError(check.reason);

      const pre = precondition('COMPLETE');
      const result = await tx.docCase.updateMany({
        where: {
          id: caseId, tenantId: ctx.tenantId, deletedAt: null,
          status: { in: pre.status }, processHandoffState: { in: pre.processHandoffState },
        },
        data: {
          processHandoffState: ProcessHandoffState.COMPLETED,
          processCompletedAt:  new Date(),
          processCompletedBy:  ctx.userId,
        },
      });
      if (result.count === 0) throw new ConflictError();

      await this.event(tx, ctx, caseId, DocEventType.PROCESS_CASE_COMPLETED, {});
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_CASE_COMPLETED', entityType: 'DocCase', entityId: caseId,
        operation: 'UPDATE', payload: { caseNumber: docCase.caseNumber },
      });
      return tx.docCase.findFirst({ where: { id: caseId }, include: { lead: true, preset: true } });
    }));
  }

  /**
   * Process returns a pending case to Documentation. Reason is always required;
   * a note is required only when the reason is OTHER (ratified 2026-10-19).
   */
  async returnToDocumentation(
    ctx: TenantContext, caseId: string, reasonCode: ProcessReturnReason, note: string, restrictToUserId?: string,
  ) {
    const reasonCheck = checkReturnReason(reasonCode, note);
    if (!reasonCheck.allowed) throw new ValidationError(reasonCheck.reason!);

    const result = await this.prisma.$transaction(async (tx) => {
      // Ownership only: a wrong-state case stays a 422 for callers who can see it.
      const docCase = await this.load(tx, ctx, caseId, processCaseVisibilityWhere(restrictToUserId));

      const check = canTransition('RETURN', docCase.status, docCase.processHandoffState);
      if (!check.allowed) throw new BusinessRuleViolationError(check.reason);

      const now = new Date();
      const pre = precondition('RETURN');
      const result = await tx.docCase.updateMany({
        where: {
          id: caseId, tenantId: ctx.tenantId, deletedAt: null,
          status: { in: pre.status }, processHandoffState: { in: pre.processHandoffState },
        },
        data: {
          status:                  DocCaseStatus.RETURNED_TO_DOCUMENTATION,
          processHandoffState:     ProcessHandoffState.RETURNED,
          processReturnedAt:       now,
          processReturnCount:      { increment: 1 },
          processReturnReasonCode: reasonCode,
          processReturnReasonNote: note.trim() || null,
        },
      });
      if (result.count === 0) throw new ConflictError();

      await this.event(tx, ctx, caseId, DocEventType.PROCESS_HANDOFF_RETURNED, {
        reasonCode, hasNote: !!note.trim(),
      });
      // In-transaction audit (design §H): the hash-chain append shares the state-change tx.
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_HANDOFF_RETURNED', entityType: 'DocCase', entityId: caseId,
        operation: 'UPDATE', payload: { caseNumber: docCase.caseNumber, reasonCode, processReturnCount: docCase.processReturnCount + 1 },
      });
      return tx.docCase.findFirst({ where: { id: caseId }, include: { lead: true, preset: true } });
    });

    // Post-commit, best-effort: notify the Process side a case was returned to Documentation.
    await this.notifyProcess(ctx, result, 'returned to Documentation', 'A Process case was returned to Documentation.');
    return result;
  }

  /**
   * Active tenant users eligible for assignment. pool 'owner' = E-owner (case-owner picker),
   * 'component' = E-component (component assignee picker).
   */
  async listAssignees(ctx: TenantContext, pool: 'owner' | 'component' = 'owner') {
    return this.prisma.user.findMany({
      where: pool === 'owner' ? caseOwnerWhere(ctx.tenantId) : componentAssigneeWhere(ctx.tenantId),
      select: { id: true, firstName: true, lastName: true, email: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * The Process case queue. Returns the three Process-relevant statuses (or one,
   * when `status` is given), scoped by the view-all/self rule: a caller with
   * `restrictToUserId` set (no process:case:view-all) sees only cases where
   * processAssignedTo = self. Header `counts` are scoped the same way.
   */
  async listCasesForProcess(
    ctx: TenantContext,
    opts: {
      bucket?: ProcessBucket;
      search?: string;
      page?: number;
      pageSize?: number;
      restrictToUserId?: string;
    } = {},
  ) {
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.min(100, opts.pageSize ?? 50);
    const skip = (page - 1) * pageSize;

    // Tenant + soft-delete + Process status set + view-all/self scope. Search and scope
    // go in an AND array so neither can clobber the other's keys (cf. listCases).
    const conjuncts: Prisma.DocCaseWhereInput[] = [processCaseVisibilityWhere(opts.restrictToUserId)];
    if (opts.search) {
      const code = caseCodeOf(opts.search); // an ID with the firm's older letters still finds its file
      const calledThat: Prisma.LeadWhereInput = { OR: [
        { firstName: { contains: opts.search, mode: 'insensitive' } },
        { lastName:  { contains: opts.search, mode: 'insensitive' } },
        { company:   { contains: opts.search, mode: 'insensitive' } },
      ] };
      // Asked once, first: inside the four questions below the name indexes cannot be used. `deletedAt: {}`: a file outlives its lead.
      // Under three letters the indexes cannot help either.
      const named = opts.search.length < 3 ? null : await this.prisma.lead.findMany({ where: { tenantId: ctx.tenantId, deletedAt: {}, ...calledThat }, select: { id: true }, take: MANY_NAMES + 1 });
      conjuncts.push({
        OR: [
          ...(code ? fileWithCode(code) : []),
          { caseNumber: { contains: opts.search, mode: 'insensitive' } },
          !named || named.length > MANY_NAMES ? { lead: { is: calledThat } } : { leadId: { in: named.map(l => l.id) } },
        ],
      });
    }
    // Each pill is a ProcessBucket predicate ANDed with the Process status set.
    const bucket = opts.bucket ? bucketWhere(opts.bucket) : {};
    const statusSet: Prisma.DocCaseWhereInput = { status: { in: PROCESS_QUEUE_STATUSES } };

    const where: Prisma.DocCaseWhereInput = {
      tenantId: ctx.tenantId,
      deletedAt: null,
      AND: [...conjuncts, statusSet, bucket],
    };
    // Counts use the SAME tenant+scope over the full Process status set (independent of
    // the bucket filter) so the header totals never collapse to the active pill.
    const countsWhere: Prisma.DocCaseWhereInput = {
      tenantId: ctx.tenantId,
      deletedAt: null,
      AND: [...conjuncts, statusSet],
    };

    const [cases, grouped, overdueCount, completedCount, standIns] = await Promise.all([
      this.prisma.docCase.findMany({
        where,
        include: {
          lead: { select: { id: true, firstName: true, lastName: true, company: true, phone: true } },
          preset: { select: { id: true, name: true } },
          caseType: { select: { id: true, name: true } },
        },
        orderBy: { processHandoffAt: 'asc' },
        skip,
        take: pageSize,
      }),
      this.prisma.docCase.groupBy({
        by: ['status'],
        where: countsWhere,
        _count: { _all: true },
      }),
      this.prisma.docCase.count({ where: { ...countsWhere, dueDate: { lt: new Date() } } }),
      // Completed cases keep status=TRANSFERRED_TO_PROCESS, so the status groupBy can't split
      // them out — one extra scoped count, subtracted from processing below.
      this.prisma.docCase.count({ where: { ...countsWhere, status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.COMPLETED } }),
      loadStandIns(this.prisma, ctx.tenantId),
    ]);
    const nearest = standIns && await nearestDates(this.prisma, ctx.tenantId, cases.map(c => c.id), standIns);

    // DocCase has no user relation for processHandoffBy / processAssignedTo — resolve both from
    // ONE tenant-scoped lookup (cf. the Lead ownerMap pattern). processHandoffByName is a display
    // string; assignedUser matches the FE shape so the "Assigned" column/field renders a name.
    const userIds = [...new Set(
      cases.flatMap((c) => [c.processHandoffBy, c.processAssignedTo]).filter((x): x is string => !!x),
    )];
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds }, tenantId: ctx.tenantId },
          select: { id: true, firstName: true, lastName: true, email: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const n = (s: DocCaseStatus) => grouped.find((g) => g.status === s)?._count._all ?? 0;

    return {
      cases: cases.map((c) => {
        const hb = c.processHandoffBy ? userById.get(c.processHandoffBy) : undefined;
        return {
          ...c,
          processHandoffByName: hb ? nameOf(hb) : null,
          assignedUser: assigneeShape(c.processAssignedTo ? userById.get(c.processAssignedTo) : undefined),
          ...(nearest && { nearest: nearest.get(c.id) ?? null }),
        };
      }),
      counts: {
        incoming: n(DocCaseStatus.PENDING_PROCESS_REVIEW),
        processing: n(DocCaseStatus.TRANSFERRED_TO_PROCESS) - completedCount,
        completed: completedCount,
        returned: n(DocCaseStatus.RETURNED_TO_DOCUMENTATION),
        overdue: overdueCount,
      },
      page,
      pageSize,
      ...(nearest && { deadlines: true }), // only while the firm has them on
    };
  }

  /**
   * Process case detail. Same view-all/self scope as the queue — an out-of-scope
   * or other-tenant id reads as not-found (404), matching getCaseById's convention.
   * Returns the case + events + requirements (DocCaseDocument) + uploaded documents + notes.
   */
  async getCaseForProcess(ctx: TenantContext, caseId: string, opts: { restrictToUserId?: string } = {}) {
    const [docCase, withDeadlines] = await Promise.all([this.prisma.docCase.findFirst({
      where: {
        id: caseId, tenantId: ctx.tenantId, deletedAt: null,
        ...processCaseVisibilityWhere(opts.restrictToUserId),
        AND: [handedToProcessWhere],
      },
      include: {
        lead: { select: { id: true, firstName: true, lastName: true, company: true, email: true, phone: true, status: true } },
        preset: { select: { id: true, name: true, category: true, color: true, icon: true } },
        caseType: { select: { id: true, name: true } },
        documents: {
          where: { deletedAt: null },
          orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
          include: { componentSources: COMPONENT_SOURCES_INCLUDE }, // no storageRefs: file bytes only leave through /process/files/:id/content
        },
        policyAssignments: POLICY_ASSIGNMENTS_INCLUDE,
        uploadedDocuments: {
          where: { deletedAt: null, isActive: true },
          orderBy: [{ createdAt: 'desc' }],
          select: {
            id: true, category: true, name: true, originalFilename: true, mimeType: true,
            sizeBytes: true, status: true, sourceChannel: true, uploadedByParty: true,
            clientVisible: true, isActive: true, receivedAt: true, requirementId: true, createdAt: true,
          },
        },
        events: { orderBy: { createdAt: 'desc' }, take: 100 },
        caseNotes: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' } },
        _count: { select: { documents: true } },
      },
    }), extras.on ? deadlinesOn(this.prisma, ctx.tenantId) : false]);
    if (!docCase) throw new ResourceNotFoundError();
    const people = await this.prisma.user.findMany({
      where: { id: { in: [docCase.processAssignedTo, docCase.processHandoffBy].filter((x): x is string => !!x) }, tenantId: ctx.tenantId },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    const assignee = people.find((u) => u.id === docCase.processAssignedTo);
    const handoffBy = people.find((u) => u.id === docCase.processHandoffBy);
    // Owner invariant (not E-owner): null = no owner; true iff owner is ACTIVE, not deleted, holds view-all.
    const ownerEligible = docCase.processAssignedTo
      ? !!(await this.prisma.user.findFirst({
          where: {
            id: docCase.processAssignedTo, status: UserStatus.ACTIVE, deletedAt: null,
            tenantId: ctx.tenantId, ...holdsPermissionWhere(ctx.tenantId, 'process:case:view-all'),
          },
          select: { id: true },
        }))
      : null;
    const { documents, policyAssignments, ...rest } = docCase;
    const partIds = policyAssignments.flatMap(pa => pa.components.map(c => c.id));
    const [shapedPolicies, deadlines, board] = await Promise.all([
      loadShapedPolicyAssignments(this.prisma, ctx.tenantId, policyAssignments, docCase.caseTypeId),
      withDeadlines ? caseDeadlines(this.prisma, ctx.tenantId, partIds, { userId: ctx.userId, viewAll: !opts.restrictToUserId }) : null,
      // The two dates alone are every firm's, and come by themselves: no screen of the other rules then shows.
      extras.on ? null : loadBoard(this.prisma, ctx.tenantId, partIds, { userId: ctx.userId, viewAll: !opts.restrictToUserId }),
    ]);
    return {
      ...rest,
      documents: shapeDocuments(documents),
      policyAssignments: shapedPolicies,
      assignedUser: assigneeShape(assignee),
      processHandoffByName: handoffBy ? nameOf(handoffBy) : null,
      ownerEligible,
      deadlines,
      ...(board && { componentDates: board.dates }),
    };
  }

  /**
   * Assign a Process case to a case owner. Writes ONLY processAssignedTo (updatedAt is
   * bumped by Prisma); status and handoff state are untouched. The assignee must CURRENTLY
   * be in the case-owner pool (E-owner: E-component and holds `process:case:view-all`; the
   * same pool GET /assignees?pool=owner lists). Emits a DocCaseEvent + hash-chain audit row
   * in the same transaction.
   */
  async assign(ctx: TenantContext, caseId: string, assigneeUserId: string) {
    const assignee = await this.prisma.user.findFirst({
      where: { id: assigneeUserId, ...caseOwnerWhere(ctx.tenantId) },
      select: { id: true },
    });
    if (!assignee) throw new ValidationError('Assignee is not in the Process case-owner pool of this tenant.');

    return this.prisma.$transaction((tx) => keepHolders(tx, ctx, { caseIds: [caseId] }, async () => {
      const docCase = await this.load(tx, ctx, caseId, handedToProcessWhere);
      const previous = docCase.processAssignedTo;

      await tx.docCase.update({
        where: { id: caseId },
        data: { processAssignedTo: assigneeUserId },
      });

      await this.event(tx, ctx, caseId, DocEventType.PROCESS_CASE_ASSIGNED, {
        processAssignedTo: assigneeUserId, previous,
      });
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_CASE_ASSIGNED', entityType: 'DocCase', entityId: caseId,
        operation: 'UPDATE',
        payload: { caseNumber: docCase.caseNumber, processAssignedTo: assigneeUserId, previous },
      });
      return tx.docCase.findFirst({ where: { id: caseId }, include: { lead: true, preset: true } });
    }));
  }

  /**
   * Process dashboard KPI counts: how many rows each queue pill lists (same buckets, same scope).
   */
  async dashboard(ctx: TenantContext, opts: { restrictToUserId?: string } = {}) {
    const scope = processCaseVisibilityWhere(opts.restrictToUserId);
    const count = (bucket: ProcessBucket) => this.prisma.docCase.count({
      where: { tenantId: ctx.tenantId, deletedAt: null, AND: [scope, { status: { in: PROCESS_QUEUE_STATUSES } }, bucketWhere(bucket)] },
    });

    const [incoming, processing, completed, returned, overdue] = await Promise.all([
      count('incoming'), count('processing'), count('completed'), count('returned'), count('overdue'),
    ]);
    return { incoming, processing, completed, returned, overdue };
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * Phase 1c — "Initialize timeline" (Manager): set the case's primary CaseType (Q1) and
   * materialize the engine timeline. A dedicated Process entry point because the Documentation
   * set-case-type endpoint is doc:edit-gated. 409 if a timeline already exists (no duplicate
   * stages — the check runs before any write). Reuses the engine's createTimeline.
   */
  async initializeTimeline(ctx: TenantContext, caseId: string, caseTypeId: string, restrictToUserId?: string) {
    const docCase = await this.prisma.docCase.findFirst({
      where: {
        id: caseId, tenantId: ctx.tenantId, deletedAt: null,
        ...processCaseVisibilityWhere(restrictToUserId), AND: [handedToProcessWhere],
      },
      select: { id: true },
    });
    if (!docCase) throw new ResourceNotFoundError();
    const existing = await this.prisma.caseTimeline.findUnique({ where: { caseId } });
    if (existing) throw new DuplicateResourceError('This case already has a timeline.');
    const type = await this.prisma.caseType.findFirst({ where: { id: caseTypeId, tenantId: ctx.tenantId } });
    if (!type) throw new ResourceNotFoundError();
    if (type.status !== CaseTypeStatus.ACTIVE) throw new BusinessRuleViolationError('The selected case type is not ACTIVE.');
    await this.prisma.docCase.update({ where: { id: caseId }, data: { caseTypeId } });
    return new CaseTimelineService(this.prisma).createTimeline({ tenantId: ctx.tenantId, userId: ctx.userId }, caseId);
  }

  /**
   * Phase 1d — set a Process status on a requirement. Writes ONLY processRequirementStatus (the
   * Documentation-owned DocDocumentStatus and progress counters are never touched). Scope: view-all
   * callers may annotate any requirement of a case handed to Process; everyone else must be
   * E-component, the case must be TRANSFERRED_TO_PROCESS, and the requirement must have a live
   * source to a live component assigned to them (manual requirements -> 404). Scope misses are 404
   * before the Frozen 422. The case row is held FOR SHARE for the whole write so a concurrent
   * complete() cannot commit between the Frozen check and the update. null clears the annotation.
   */
  async annotateRequirement(
    ctx: TenantContext, caseId: string, reqId: string,
    status: ProcessRequirementStatus | null, restrictToUserId?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "DocCase" WHERE id = ${caseId}::uuid AND "tenantId" = ${ctx.tenantId}::uuid AND "deletedAt" IS NULL FOR SHARE`;
      if (!locked.length) throw new ResourceNotFoundError();
      const c = await tx.docCase.findFirst({ where: { id: caseId, AND: [handedToProcessWhere] }, select: { status: true, processHandoffState: true } });
      if (!c) throw new ResourceNotFoundError();
      if (restrictToUserId) {
        if (c.status !== DocCaseStatus.TRANSFERRED_TO_PROCESS) throw new ResourceNotFoundError();
        const eligible = await tx.user.count({ where: { id: restrictToUserId, ...componentAssigneeWhere(ctx.tenantId) } });
        if (!eligible) throw new ResourceNotFoundError();
      }
      const req = await tx.docCaseDocument.findFirst({
        where: {
          id: reqId, caseId, tenantId: ctx.tenantId, deletedAt: null,
          ...(restrictToUserId && {
            componentSources: { some: { deletedAt: null, policyComponent: { deletedAt: null, assignedTo: restrictToUserId } } },
          }),
        },
        select: { processRequirementStatus: true },
      });
      if (!req) throw new ResourceNotFoundError();
      if (c.processHandoffState === ProcessHandoffState.COMPLETED) {
        throw new BusinessRuleViolationError('Process complete — requirements are read-only.');
      }
      if (req.processRequirementStatus === status) return tx.docCaseDocument.findUniqueOrThrow({ where: { id: reqId } });
      const links = await tx.docCaseDocumentComponentSource.findMany({ where: { tenantId: ctx.tenantId, documentId: reqId, deletedAt: null }, select: { policyComponentId: true } });
      const parts = [...new Set(links.map(l => l.policyComponentId))], before = await settleBefore(tx, ctx, parts);
      const updated = await tx.docCaseDocument.update({ where: { id: reqId }, data: { processRequirementStatus: status } });
      await this.audit.appendInTx(tx, {
        tenantId: ctx.tenantId, actorUserId: ctx.userId,
        eventType: 'PROCESS_REQUIREMENT_ANNOTATED', entityType: 'DocCaseDocument', entityId: reqId,
        operation: 'UPDATE', payload: { caseId, processRequirementStatus: status, from: req.processRequirementStatus, to: status },
      });
      // A paper that moved is an answer for every component that needs it.
      if (before) await recordActs(tx, ctx, before, new Map(parts.map(id => [id, { act: { kind: 'ANSWER', by: ctx.userId, at: before.now } }])));
      return updated;
    });
  }

  /**
   * Best-effort Process notification (queue / return). Recipient = assigned executive when set,
   * else the Process Manager pool, minus the actor. Never throws (notifications are side-effects).
   */
  private async notifyProcess(
    ctx: TenantContext,
    caseRow: { caseNumber: string | null; processAssignedTo: string | null } | null,
    titleSuffix: string,
    message: string,
  ) {
    if (!caseRow) return;
    try {
      const recipients = await resolveProcessRecipients(this.prisma, ctx.tenantId, caseRow.processAssignedTo, ctx.userId);
      if (!recipients.length) return;
      await this.notifications.createMany(recipients.map((recipientUserId) => ({
        tenantId: ctx.tenantId,
        recipientUserId,
        type: NotificationType.PROCESS_CASE_RETURNED,
        title: `Case ${caseRow.caseNumber ?? ''}`.trim() + ` ${titleSuffix}`,
        message,
        actionUrl: '/process',
      })));
    } catch { /* notifications are best-effort */ }
  }

  private async load(tx: Prisma.TransactionClient, ctx: TenantContext, caseId: string, scope: Prisma.DocCaseWhereInput = {}) {
    const docCase = await tx.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null, AND: [scope] },
    });
    if (!docCase) throw new ResourceNotFoundError();
    return docCase;
  }

  private async event(
    tx: Prisma.TransactionClient, ctx: TenantContext, caseId: string,
    eventType: DocEventType, payload: Record<string, unknown>,
  ) {
    await tx.docCaseEvent.create({
      data: {
        tenantId: ctx.tenantId, caseId, eventType, actorUserId: ctx.userId,
        payload: payload as Prisma.InputJsonValue,
      },
    });
  }
}
