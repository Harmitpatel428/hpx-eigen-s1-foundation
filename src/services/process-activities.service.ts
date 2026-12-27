import { PrismaClient, ProcessActivityType, ProcessActivityState, Prisma } from '@prisma/client';
import { ValidationError, ResourceNotFoundError } from '../types/exceptions';
import { processCaseVisibilityWhere, handedToProcessWhere } from '../utils/process-case-visibility.helper';
import { bucketRange } from '../utils/follow-up.helper';
import { withClient } from '../utils/overdue.helper';
import type { TenantContext } from './documentation.service';

export type ProcessActivityFilter = 'ALL' | 'DUE_TODAY' | 'UPCOMING' | 'OVERDUE' | 'MINE';

/**
 * Per-case Process activity feed. Physically separate table from DocActivity, so Process
 * rows never appear on Documentation surfaces and vice-versa. Every operation checks that
 * the parent case is visible to the caller (processAssignedTo = self unless view-all) — an
 * out-of-scope or other-tenant case reads as not-found (404).
 */
export class ProcessActivitiesService {
  constructor(private readonly prisma: PrismaClient) {}

  /** The parent case, restricted to the caller's Process visibility. Throws 404 if invisible. */
  private async assertCaseVisible(ctx: TenantContext, caseId: string, restrictToUserId?: string) {
    const c = await this.prisma.docCase.findFirst({
      where: { id: caseId, tenantId: ctx.tenantId, deletedAt: null, ...processCaseVisibilityWhere(restrictToUserId), AND: [handedToProcessWhere] },
      select: { id: true },
    });
    if (!c) throw new ResourceNotFoundError();
  }

  /** The activity by id, only if its case is visible to the caller. Throws 404 otherwise. */
  private async loadVisible(ctx: TenantContext, id: string, restrictToUserId?: string) {
    const a = await this.prisma.processActivity.findFirst({
      where: {
        id, tenantId: ctx.tenantId, deletedAt: null,
        case: { deletedAt: null, ...processCaseVisibilityWhere(restrictToUserId), AND: [handedToProcessWhere] },
      },
    });
    if (!a) throw new ResourceNotFoundError();
    return a;
  }

  /** ProcessActivity has no actor relation — resolve display names with a manual map. */
  private async withActors<T extends { actorUserId: string | null }>(ctx: TenantContext, rows: T[]) {
    const ids = [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids }, tenantId: ctx.tenantId }, select: { id: true, firstName: true, lastName: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => ({ ...r, actor: r.actorUserId ? byId.get(r.actorUserId) ?? null : null }));
  }

  /** All (non-deleted) activities on one visible case, pending first (by schedule), then the log. */
  async listForCase(ctx: TenantContext, caseId: string, restrictToUserId?: string) {
    await this.assertCaseVisible(ctx, caseId, restrictToUserId);
    const rows = await this.prisma.processActivity.findMany({
      where: { tenantId: ctx.tenantId, caseId, deletedAt: null },
      orderBy: [{ state: 'asc' }, { scheduledAt: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return this.withActors(ctx, rows);
  }

  /**
   * Phase 2c — department-wide Process activity feed for the /process Activities toggle.
   * Scoped by the SAME view-all/self rule as the queue (processCaseVisibilityWhere on the parent
   * case), so a non-view-all caller only sees activities on cases assigned to them. Each row carries
   * its case identity (company/person/caseNumber) for the shared ActivitiesView. MINE narrows to the
   * caller's OWN assigned cases (processAssignedTo = self) regardless of view-all — the Process
   * analogue of Documentation's actor-based MINE (Process scopes by assignment, not by who logged it).
   */
  async listGlobal(
    ctx: TenantContext,
    restrictToUserId: string | undefined,
    filter: ProcessActivityFilter = 'ALL',
    page = 1,
    pageSize = 50,
    leadIds?: string[], // of these clients only
  ) {
    const where = this.listWhere(ctx, restrictToUserId, filter);
    if (leadIds) where.AND = { case: { leadId: { in: leadIds } } };
    const skip = (page - 1) * pageSize;
    const [rows, total] = await Promise.all([
      this.prisma.processActivity.findMany({
        where,
        orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }], // equal dates keep their order from page to page
        skip,
        take: pageSize,
        include: { case: { select: { id: true, caseNumber: true, lead: { select: { id: true, company: true, firstName: true, lastName: true } } } } },
      }),
      this.prisma.processActivity.count({ where }),
    ]);
    const data = await this.withActors(ctx, rows);
    return { data, total, page, pageSize };
  }

  /** What a list shows. */
  private listWhere(ctx: TenantContext, restrictToUserId: string | undefined, filter: ProcessActivityFilter) {
    const where: Prisma.ProcessActivityWhereInput = {
      tenantId: ctx.tenantId,
      deletedAt: null,
      case: { deletedAt: null, lead: { deletedAt: null }, ...processCaseVisibilityWhere(restrictToUserId), AND: [handedToProcessWhere] },
    };
    if (filter === 'DUE_TODAY' || filter === 'UPCOMING' || filter === 'OVERDUE') {
      where.scheduledAt = bucketRange(filter); // Indian calendar day, as in Sales
      where.state = ProcessActivityState.PENDING;
    } else if (filter === 'MINE') {
      where.case = { deletedAt: null, lead: { deletedAt: null }, ...processCaseVisibilityWhere(ctx.userId), AND: [handedToProcessWhere] };
      where.state = ProcessActivityState.PENDING;
    }
    return where;
  }

  /** How many rows a list has, without the rows. */
  total(ctx: TenantContext, restrictToUserId: string | undefined, filter: ProcessActivityFilter): Promise<number> {
    return this.prisma.processActivity.count({ where: this.listWhere(ctx, restrictToUserId, filter) });
  }

  /** The header's figures: each the total of its own list. Upcoming only says whether there is any. */
  async counts(ctx: TenantContext, restrictToUserId: string | undefined) {
    const [overdue, dueToday, next, mine, mineLate] = await Promise.all([
      this.total(ctx, restrictToUserId, 'OVERDUE'), this.total(ctx, restrictToUserId, 'DUE_TODAY'),
      this.prisma.processActivity.findFirst({ where: this.listWhere(ctx, restrictToUserId, 'UPCOMING'), select: { id: true } }),
      this.total(ctx, restrictToUserId, 'MINE'),
      this.prisma.processActivity.findFirst({ where: { ...this.listWhere(ctx, restrictToUserId, 'MINE'), scheduledAt: bucketRange('OVERDUE') }, select: { id: true } }),
    ]);
    return { overdue, dueToday, upcoming: !!next, mine, mineOverdue: !!mineLate };
  }

  /** Every case in the OVERDUE list with its client and the date of its oldest row there: the list without its rows. */
  async overdueSince(ctx: TenantContext, restrictToUserId: string | undefined): Promise<{ caseId: string; leadId: string; since: Date }[]> {
    const rows = await this.prisma.processActivity.groupBy({ by: ['caseId'], where: this.listWhere(ctx, restrictToUserId, 'OVERDUE'), _min: { scheduledAt: true } });
    return withClient(this.prisma, ctx.tenantId, rows);
  }

  /** Create an activity on a visible case. scheduledAt => PENDING (a follow-up); else COMPLETED (a log entry). */
  async create(
    ctx: TenantContext, caseId: string, restrictToUserId: string | undefined,
    input: { type: string; subject: string; scheduledAt?: string; metadata?: Record<string, unknown> },
  ) {
    if (!Object.values(ProcessActivityType).includes(input.type as ProcessActivityType)) throw new ValidationError('Invalid activity type.');
    const subject = (input.subject ?? '').trim();
    if (!subject) throw new ValidationError('Subject is required.');
    let scheduledAt: Date | null = null;
    if (input.scheduledAt) {
      scheduledAt = new Date(input.scheduledAt);
      if (Number.isNaN(scheduledAt.getTime())) throw new ValidationError('scheduledAt is not a valid date.');
    }
    await this.assertCaseVisible(ctx, caseId, restrictToUserId);
    return this.prisma.processActivity.create({
      data: {
        tenantId: ctx.tenantId,
        caseId,
        actorUserId: ctx.userId,
        type: input.type as ProcessActivityType,
        subject,
        state: scheduledAt ? ProcessActivityState.PENDING : ProcessActivityState.COMPLETED,
        scheduledAt,
        completedAt: scheduledAt ? null : new Date(),
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  /** Edit a PENDING activity in place (reschedule / notes). Notes live on metadata.notes. */
  async update(ctx: TenantContext, id: string, restrictToUserId: string | undefined, patch: { scheduledAt?: string; notes?: string }) {
    const a = await this.loadVisible(ctx, id, restrictToUserId);
    if (a.state !== ProcessActivityState.PENDING) throw new ValidationError('Only pending activities can be edited.');
    const data: Prisma.ProcessActivityUpdateInput = {};
    if (patch.scheduledAt !== undefined) {
      const d = new Date(patch.scheduledAt);
      if (Number.isNaN(d.getTime())) throw new ValidationError('scheduledAt is not a valid date.');
      data.scheduledAt = d;
    }
    if (patch.notes !== undefined) {
      data.metadata = { ...(a.metadata as Record<string, unknown>), notes: patch.notes.trim() || undefined } as Prisma.InputJsonValue;
    }
    return this.prisma.processActivity.update({ where: { id: a.id }, data });
  }

  /** Complete a visible activity; optionally spawn a follow-up PENDING activity. */
  async complete(ctx: TenantContext, id: string, restrictToUserId: string | undefined, opts: { nextFollowUp?: string; note?: string }) {
    const a = await this.loadVisible(ctx, id, restrictToUserId);
    return this.prisma.$transaction(async (tx) => {
      // Conditional write: a double-click must not complete it twice and add a second follow-up.
      const { count } = await tx.processActivity.updateMany({
        where: { id: a.id, state: ProcessActivityState.PENDING },
        data: {
          state: ProcessActivityState.COMPLETED,
          completedAt: new Date(),
          ...(opts.note ? { metadata: { ...(a.metadata as Record<string, unknown>), completionNote: opts.note.trim() } as Prisma.InputJsonValue } : {}),
        },
      });
      if (count === 0) throw new ValidationError('Only pending activities can be completed.');
      if (opts.nextFollowUp) {
        const d = new Date(opts.nextFollowUp);
        if (Number.isNaN(d.getTime())) throw new ValidationError('nextFollowUp is not a valid date.');
        await tx.processActivity.create({
          data: {
            tenantId: ctx.tenantId, caseId: a.caseId, actorUserId: ctx.userId,
            type: ProcessActivityType.FOLLOW_UP, subject: a.subject,
            state: ProcessActivityState.PENDING, scheduledAt: d,
          },
        });
      }
      return tx.processActivity.findUniqueOrThrow({ where: { id: a.id } });
    });
  }
}
