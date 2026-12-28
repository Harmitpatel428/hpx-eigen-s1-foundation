import { PrismaClient, Prisma } from '@prisma/client';
import { TenantContext } from './lead.service';
import { ResourceNotFoundError, ValidationError } from '../types/exceptions';
import { buildOwnerFilter, buildAssigneeConjuncts, ScopeType, LeadOwnerFilter } from '../utils/scope.helper';
import { phoneSearchCondition } from '../utils/phone-search.util';
import { AuditService } from './audit.service';
import {
  FOLLOW_UP_ACTIVITY_TYPES, FOLLOW_UP_REQUIRED_STAGES, setLeadFollowUp, lockLeadFollowUp, normalizeFollowUpDate,
  bucketRange, bucketOf, followUpActivityFor, type FollowUpBucket,
} from '../utils/follow-up.helper';

const LEAD_SELECT = { id: true, firstName: true, lastName: true, stage: true, company: true } as const;
const FOLLOW_UP_STAGE_LIST = [...FOLLOW_UP_REQUIRED_STAGES];

/** A follow-up moved from Activities is a lead edit: audit it like one. */
async function auditFollowUpMove(
  tx: Prisma.TransactionClient, ctx: TenantContext, leadId: string,
  fu: { changed: boolean; date: Date | null; previous: Date | null },
) {
  if (!fu.changed) return;
  await new AuditService(tx as any).appendInTx(tx, {
    tenantId: ctx.tenantId,
    eventType: 'LEAD_UPDATED',
    entityType: 'Lead',
    entityId: leadId,
    actorUserId: ctx.userId,
    operation: 'UPDATE',
    payload: { changes: { followUpDate: fu.date }, via: 'lead-activities' },
    beforeState: { followUpDate: fu.previous },
    afterState: { followUpDate: fu.date },
  });
}

export type GlobalFilter = 'ALL' | 'DUE_TODAY' | 'UPCOMING' | 'OVERDUE' | 'MINE';

/** An activity as a list row. `overdue` from the same business-day bounds as the buckets. */
function taskRow(a: any, now: Date) {
  return {
    ...a,
    kind: 'TASK' as const,
    openTask: a.state === 'PENDING',
    overdue: a.state === 'PENDING' && !!a.scheduledAt && bucketOf(a.scheduledAt, now) === 'OVERDUE',
  };
}

/**
 * A lead's follow-up as a list row. With an open follow-up task the row IS that task (Quick
 * complete works); without one it is task-less: id `followup:<leadId>`, openTask false. Either way
 * `scheduledAt` is the lead's follow-up date (the date bucketed is the date shown) and `leadId` is
 * set — clients never parse the id.
 */
function followUpRow(tenantId: string, l: any, bucket: FollowUpBucket) {
  const open = l.leadActivities[0];
  const { type, subject } = followUpActivityFor(l.stage);
  const base = open ?? {
    id: `followup:${l.id}`, tenantId, actorUserId: null, type, subject, state: 'PENDING',
    metadata: {}, completedAt: null, createdAt: l.updatedAt, updatedAt: l.updatedAt, deletedAt: null,
  };
  return {
    ...base,
    leadId: l.id,
    scheduledAt: l.followUpDate,
    kind: 'FOLLOW_UP' as const,
    openTask: !!open,
    overdue: bucket === 'OVERDUE',
    lead: { id: l.id, firstName: l.firstName, lastName: l.lastName, stage: l.stage, company: l.company },
  };
}

export interface ActivityScopeContext {
  scope: ScopeType;
  teamId: string | null;
  departmentId: string | null;
}

export class LeadActivitiesService {
  constructor(private readonly prisma: PrismaClient) {}

  async listGlobal(
    ctx: TenantContext, filter: GlobalFilter, page: number, pageSize: number,
    scopeCtx?: ActivityScopeContext,
    search?: string,
    ownerId?: string,
    roleId?: string,
    leadIds?: string[], // of these leads only
  ) {
    const now = new Date();

    // Build lead-ownership filter from the user's ABAC scope
    const ownerFilter: LeadOwnerFilter = scopeCtx
      ? await buildOwnerFilter(scopeCtx.scope, ctx.userId, scopeCtx.teamId, scopeCtx.departmentId, this.prisma, true)
      : {};

    // Exclude activities whose lead has been soft-deleted
    const leadFilter: any = { deletedAt: null, ...ownerFilter };

    // Role/Assignee filter (Sales Leads page) — ANDs onto lead.ownerId, the
    // same field Leads' own Assignee filter targets. Composes with, never
    // widens, the ABAC ownerFilter above. Distinct from MINE's actorUserId
    // (who logged the activity) below.
    const assigneeConjuncts = await buildAssigneeConjuncts(ownerId, roleId, ctx.tenantId, this.prisma);

    // R3: shared phone + text search on the lead, same abstraction as leads list
    if (search) {
      const textConditions: Prisma.LeadWhereInput[] = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { company: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
      ];
      const phoneCond = phoneSearchCondition(search, ctx.tenantId);
      if (phoneCond) textConditions.push(phoneCond);
      // Through AND, never `leadFilter.OR =`: that replaced the OWN scope's own OR (ownerId | managerId).
      assigneeConjuncts.push({ OR: textConditions });
    }
    if (leadIds) assigneeConjuncts.push({ id: { in: leadIds } });
    if (assigneeConjuncts.length > 0) leadFilter.AND = assigneeConjuncts;

    const skip = (page - 1) * pageSize;
    const result = filter === 'ALL' || filter === 'MINE'
      ? await this.listActivities(ctx, filter, skip, pageSize, leadFilter, now)
      : await this.listBucket(ctx, filter, skip, pageSize, leadFilter, now);

    const actorIds: string[] = [...new Set(
      result.rows.filter((a: any) => a.actorUserId).map((a: any) => a.actorUserId as string)
    )];
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds }, tenantId: ctx.tenantId },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const actorMap = Object.fromEntries(actors.map((u: any) => [u.id, u]));

    return {
      data: result.rows.map((a: any) => ({
        ...a,
        actor: a.actorUserId ? (actorMap[a.actorUserId] ?? null) : null,
      })),
      total: result.total,
      page,
      pageSize,
    };
  }

  private activityWhere(ctx: TenantContext, filter: 'ALL' | 'MINE', leadFilter: Prisma.LeadWhereInput): Prisma.LeadActivityWhereInput {
    return {
      tenantId: ctx.tenantId, deletedAt: null, lead: leadFilter,
      ...(filter === 'MINE' ? { actorUserId: ctx.userId, state: 'PENDING' as const } : {}),
    };
  }

  /** ALL / MINE: activity rows, as before. */
  private async listActivities(
    ctx: TenantContext, filter: 'ALL' | 'MINE', skip: number, take: number, leadFilter: Prisma.LeadWhereInput, now: Date,
  ) {
    const where = this.activityWhere(ctx, filter, leadFilter);
    const [rows, total] = await Promise.all([
      this.prisma.leadActivity.findMany({ where, orderBy: { scheduledAt: 'asc' }, skip, take, include: { lead: { select: LEAD_SELECT } } }),
      this.prisma.leadActivity.count({ where }),
    ]);
    return { rows: rows.map(a => taskRow(a, now)), total };
  }

  /**
   * DUE_TODAY / UPCOMING / OVERDUE: two streams under ONE shared lead filter (scope + search +
   * assignee, combined with AND), merged by (date asc, id asc):
   *  - FOLLOW_UP rows: one per lead whose followUpDate is in the bucket (follow-up stages only),
   *    carrying its open follow-up task if any. It leaves when its follow-up is done (markComplete).
   *  - TASK rows: PENDING activities in the bucket, minus follow-up tasks of leads that have a
   *    follow-up date (exactly the leads the first stream covers — mirrored predicate).
   * ponytail: each stream fetches skip+take rows, so deep pages cost O(page × pageSize); the UI reads page 1.
   */
  private async listBucket(
    ctx: TenantContext, bucket: FollowUpBucket, skip: number, take: number, leadFilter: Prisma.LeadWhereInput, now: Date,
  ) {
    const { leadWhere, taskWhere } = this.bucketWhere(ctx, bucket, leadFilter, now);
    const want = skip + take;
    const [leads, leadTotal, tasks, taskTotal] = await Promise.all([
      this.prisma.lead.findMany({
        where: leadWhere,
        orderBy: [{ followUpDate: 'asc' }, { id: 'asc' }],
        take: want,
        select: {
          ...LEAD_SELECT, followUpDate: true, updatedAt: true,
          leadActivities: {
            where: { deletedAt: null, state: 'PENDING', type: { in: FOLLOW_UP_ACTIVITY_TYPES } },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      }),
      this.prisma.lead.count({ where: leadWhere }),
      this.prisma.leadActivity.findMany({
        where: taskWhere,
        orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
        take: want,
        include: { lead: { select: LEAD_SELECT } },
      }),
      this.prisma.leadActivity.count({ where: taskWhere }),
    ]);

    // Merge two streams already sorted by the same key: (date, lead id) / (date, activity id).
    const a = leads.map(l => ({ key: [l.followUpDate!.getTime(), l.id] as const, row: followUpRow(ctx.tenantId, l, bucket) }));
    const b = tasks.map(t => ({ key: [t.scheduledAt!.getTime(), t.id] as const, row: taskRow(t, now) }));
    const merged: any[] = [];
    let i = 0, j = 0;
    while (merged.length < want && (i < a.length || j < b.length)) {
      const takeA = j >= b.length || (i < a.length && (a[i]!.key[0] - b[j]!.key[0] || (a[i]!.key[1] < b[j]!.key[1] ? -1 : 1)) < 0);
      merged.push(takeA ? a[i++]!.row : b[j++]!.row);
    }
    return { rows: merged.slice(skip, want), total: leadTotal + taskTotal };
  }

  /** The two streams of a bucket. */
  private bucketWhere(ctx: TenantContext, bucket: FollowUpBucket, leadFilter: Prisma.LeadWhereInput, now: Date) {
    const range = bucketRange(bucket, now);
    const datedFollowUpLead: Prisma.LeadWhereInput = { followUpDate: { not: null }, stage: { in: FOLLOW_UP_STAGE_LIST } };
    const leadWhere: Prisma.LeadWhereInput = {
      AND: [leadFilter, { tenantId: ctx.tenantId, followUpDate: range, stage: { in: FOLLOW_UP_STAGE_LIST } }],
    };
    const taskWhere: Prisma.LeadActivityWhereInput = {
      tenantId: ctx.tenantId, deletedAt: null, lead: leadFilter, state: 'PENDING', scheduledAt: range,
      NOT: { type: { in: FOLLOW_UP_ACTIVITY_TYPES }, lead: datedFollowUpLead },
    };
    return { leadWhere, taskWhere };
  }

  /** How many rows a bucket's list has, without the rows. */
  async total(ctx: TenantContext, bucket: FollowUpBucket, scopeCtx: ActivityScopeContext): Promise<number> {
    const owner = await buildOwnerFilter(scopeCtx.scope, ctx.userId, scopeCtx.teamId, scopeCtx.departmentId, this.prisma, true);
    const { leadWhere, taskWhere } = this.bucketWhere(ctx, bucket, { deletedAt: null, ...owner }, new Date());
    const [leads, tasks] = await Promise.all([this.prisma.lead.count({ where: leadWhere }), this.prisma.leadActivity.count({ where: taskWhere })]);
    return leads + tasks;
  }

  /** The Sales header's figures: each the total of its own list (same scope, same assignee filter), without the rows. */
  async counts(ctx: TenantContext, scopeCtx: ActivityScopeContext, ownerId?: string, roleId?: string) {
    const now = new Date();
    const [owner, assignee] = await Promise.all([
      buildOwnerFilter(scopeCtx.scope, ctx.userId, scopeCtx.teamId, scopeCtx.departmentId, this.prisma, true),
      buildAssigneeConjuncts(ownerId, roleId, ctx.tenantId, this.prisma),
    ]);
    const leadFilter: Prisma.LeadWhereInput = { deletedAt: null, ...owner, AND: assignee };
    const total = async (bucket: FollowUpBucket) => {
      const { leadWhere, taskWhere } = this.bucketWhere(ctx, bucket, leadFilter, now);
      const [leads, tasks] = await Promise.all([this.prisma.lead.count({ where: leadWhere }), this.prisma.leadActivity.count({ where: taskWhere })]);
      return leads + tasks;
    };
    // Upcoming only says whether there is any, so it stops at the first one.
    const any = async (bucket: FollowUpBucket) => {
      const { leadWhere, taskWhere } = this.bucketWhere(ctx, bucket, leadFilter, now);
      return !!(await this.prisma.lead.findFirst({ where: leadWhere, select: { id: true } })
        ?? await this.prisma.leadActivity.findFirst({ where: taskWhere, select: { id: true } }));
    };
    const mineWhere = this.activityWhere(ctx, 'MINE', leadFilter);
    const [overdue, dueToday, upcoming, mine, mineLate] = await Promise.all([
      total('OVERDUE'), total('DUE_TODAY'), any('UPCOMING'),
      this.prisma.leadActivity.count({ where: mineWhere }),
      this.prisma.leadActivity.findFirst({ where: { ...mineWhere, scheduledAt: bucketRange('OVERDUE', now) }, select: { id: true } }),
    ]);
    return { overdue, dueToday, upcoming, mine, mineOverdue: !!mineLate };
  }

  /** Every lead in the OVERDUE list with the date of its oldest row there: the list without its rows. */
  async overdueSince(ctx: TenantContext, scopeCtx: ActivityScopeContext): Promise<{ leadId: string; since: Date }[]> {
    const owner = await buildOwnerFilter(scopeCtx.scope, ctx.userId, scopeCtx.teamId, scopeCtx.departmentId, this.prisma, true);
    const { leadWhere, taskWhere } = this.bucketWhere(ctx, 'OVERDUE', { deletedAt: null, ...owner }, new Date());
    const [leads, tasks] = await Promise.all([
      this.prisma.lead.findMany({ where: leadWhere, select: { id: true, followUpDate: true } }),
      this.prisma.leadActivity.groupBy({ by: ['leadId'], where: taskWhere, _min: { scheduledAt: true } }),
    ]);
    return [...leads.map(l => ({ leadId: l.id, since: l.followUpDate! })), ...tasks.map(t => ({ leadId: t.leadId, since: t._min.scheduledAt! }))];
  }

  async createActivity(ctx: TenantContext, input: {
    leadId: string;
    type: string;
    subject: string;
    scheduledAt?: string;
    metadata?: Record<string, unknown>;
  }) {
    // Verify lead belongs to tenant
    const lead = await (this.prisma as any).lead.findFirst({
      where: { id: input.leadId, tenantId: ctx.tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!lead) throw new ResourceNotFoundError();
    if (input.scheduledAt) normalizeFollowUpDate(input.scheduledAt); // invalid date -> 400, not a Prisma 500

    return this.prisma.$transaction(async (tx) => {
      // Scheduling a follow-up from Activities is a reschedule: it becomes the lead's follow-up date
      // (follow-up-stage leads) and the only open follow-up task. Lead row locked first.
      if (input.scheduledAt && (FOLLOW_UP_ACTIVITY_TYPES as string[]).includes(input.type)) {
        const fu = await setLeadFollowUp(tx, ctx.tenantId, input.leadId, { date: input.scheduledAt, reschedule: true });
        await auditFollowUpMove(tx, ctx, input.leadId, fu);
      }
      return (tx as any).leadActivity.create({
        data: {
          tenantId: ctx.tenantId,
          leadId: input.leadId,
          actorUserId: ctx.userId,
          type: input.type,
          subject: input.subject,
          state: input.scheduledAt ? 'PENDING' : 'COMPLETED',
          scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
          metadata: input.metadata ?? {},
        },
      });
    });
  }

  /**
   * The task behind a task-less follow-up row, made so that it can be completed like any other. 404 when the row is
   * out of date: the follow-up was finished, or planned again, since the list was read.
   */
  async openFollowUpTask(ctx: TenantContext, leadId: string) {
    return this.prisma.$transaction(async tx => {
      const { stage, followUpDate } = await lockLeadFollowUp(tx, ctx.tenantId, leadId);
      const open = { tenantId: ctx.tenantId, leadId, state: 'PENDING' as const };
      if (!followUpDate || !FOLLOW_UP_REQUIRED_STAGES.has(stage)
        || await tx.leadActivity.count({ where: { ...open, type: { in: FOLLOW_UP_ACTIVITY_TYPES }, deletedAt: null } })) throw new ResourceNotFoundError();
      return tx.leadActivity.create({ data: { ...open, ...followUpActivityFor(stage), actorUserId: ctx.userId, scheduledAt: followUpDate, metadata: {} } });
    });
  }

  async markComplete(ctx: TenantContext, activityId: string, opts?: { note?: string; nextFollowUp?: string }) {
    const activity = await (this.prisma as any).leadActivity.findFirst({
      where: { id: activityId, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (!activity) throw new ResourceNotFoundError();

    const metadata = { ...(activity.metadata ?? {}), ...(opts?.note ? { completionNote: opts.note } : {}) };
    if (opts?.nextFollowUp) normalizeFollowUpDate(opts.nextFollowUp); // invalid date -> 400, not a Prisma 500

    const updated = await this.prisma.$transaction(async (tx: any) => {
      // Lock order Lead -> activities (same as every follow-up writer), so a concurrent PUT or
      // schedule on this lead serializes here instead of deadlocking or leaving two open tasks.
      const lead = await lockLeadFollowUp(tx, ctx.tenantId, activity.leadId);
      const { state } = await tx.leadActivity.findUniqueOrThrow({ where: { id: activityId }, select: { state: true } });
      const result = await tx.leadActivity.update({
        where: { id: activityId },
        data: { state: 'COMPLETED', completedAt: new Date(), metadata },
      });

      // A next date is a reschedule: it becomes the lead's date (follow-up-stage leads) and the only open
      // follow-up task. Without one, finishing the open follow-up clears the date, so the lead waits in no list
      // (owner, 2026-12-28: not every lead needs another follow-up). Its stage stays.
      if (opts?.nextFollowUp) {
        const fu = await setLeadFollowUp(tx, ctx.tenantId, activity.leadId, { date: opts.nextFollowUp, reschedule: true });
        await auditFollowUpMove(tx, ctx, activity.leadId, fu);
        await tx.leadActivity.create({
          data: {
            tenantId: ctx.tenantId,
            leadId: activity.leadId,
            actorUserId: ctx.userId,
            type: 'FOLLOW_UP_SCHEDULED',
            subject: 'Follow-up',
            state: 'PENDING',
            scheduledAt: new Date(opts.nextFollowUp),
            metadata: {},
          },
        });
      } else if (state === 'PENDING' && FOLLOW_UP_ACTIVITY_TYPES.includes(activity.type) && FOLLOW_UP_REQUIRED_STAGES.has(lead.stage)) {
        await auditFollowUpMove(tx, ctx, activity.leadId, await setLeadFollowUp(tx, ctx.tenantId, activity.leadId, { date: null }));
      }

      return result;
    });

    // Persist completion note to lead's main notes (best-effort — completion already succeeded)
    if (opts?.note && opts.note.trim()) {
      try {
        const noteCount = await (this.prisma as any).leadNote.count({
          where: { leadId: activity.leadId, tenantId: ctx.tenantId, deletedAt: null },
        });
        if (noteCount < 15) {
          await (this.prisma as any).leadNote.create({
            data: {
              tenantId: ctx.tenantId,
              leadId: activity.leadId,
              authorId: ctx.userId,
              content: opts.note.trim().slice(0, 500),
            },
          });
        }
      } catch (e) {
        console.error('[MARK_COMPLETE] note save failed:', e);
      }
    }

    return updated;
  }

  async bulkComplete(ctx: TenantContext, ids: string[]) {
    if (!ids.length) throw new ValidationError('ids must not be empty.');
    const result = await (this.prisma as any).leadActivity.updateMany({
      where: { id: { in: ids }, tenantId: ctx.tenantId, deletedAt: null },
      data: { state: 'COMPLETED', completedAt: new Date() },
    });
    return { count: result.count };
  }

  async listByLead(ctx: TenantContext, leadId: string, page: number, pageSize: number) {
    const lead = await (this.prisma as any).lead.findFirst({
      where: { id: leadId, tenantId: ctx.tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!lead) throw new ResourceNotFoundError();

    const where = { leadId, tenantId: ctx.tenantId, deletedAt: null };
    const skip = (page - 1) * pageSize;

    const [data, total] = await Promise.all([
      (this.prisma as any).leadActivity.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
      }) as Promise<any[]>,
      (this.prisma as any).leadActivity.count({ where }),
    ]);

    const rows: any[] = await data;
    const actorIds: string[] = [...new Set(
      rows.filter((a: any) => a.actorUserId).map((a: any) => a.actorUserId as string)
    )];
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds }, tenantId: ctx.tenantId },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const actorMap = Object.fromEntries(actors.map((u: any) => [u.id, u]));

    return {
      data: rows.map((a: any) => ({
        ...a,
        actor: a.actorUserId ? (actorMap[a.actorUserId] ?? null) : null,
      })),
      total,
      page,
      pageSize,
    };
  }
}
