import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from './audit.service';
import type { UserContext } from './case-type.service';
import { archiveError, cleanName, inOrder, listError, MAX_NAME, Stage, StatusRule } from '../domain/status-rules';
import { BusinessRuleViolationError, ConflictError, DuplicateResourceError, ResourceNotFoundError, ValidationError } from '../types/exceptions';

type Db = PrismaClient | Prisma.TransactionClient;
type ListRow = { id: string; name: string; isDefault: boolean; archived: boolean; statuses: StatusRule[] };
const TX = { maxWait: 5000, timeout: 15000 };
const LIST = { include: { statuses: true } } as const;

const listOf = (l: Prisma.ComponentStatusListGetPayload<typeof LIST>): ListRow => ({
  id: l.id, name: l.name, isDefault: l.isDefault, archived: !!l.archivedAt,
  statuses: inOrder(l.statuses.map(s => ({
    id: s.id, stage: s.stage as Stage, name: s.name, displayOrder: s.displayOrder, autoNextId: s.autoNextId,
    startsNextCycle: s.startsNextCycle, finishes: s.finishes, archived: !!s.archivedAt,
  }))),
});

/** Every list of the firm, archived ones too: a component can still show a status of one. */
export async function loadStatusLists(db: Db, tenantId: string): Promise<ListRow[]> {
  return (await db.componentStatusList.findMany({ where: { tenantId }, ...LIST, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })).map(listOf);
}
export type StatusLists = Awaited<ReturnType<typeof loadStatusLists>>;

/** Where a firm sets up its statuses. Every write locks the firm's lists, so two admins cannot make a circle together. */
export class StatusListsService {
  private readonly audit: AuditService;
  constructor(private readonly prisma: PrismaClient) { this.audit = new AuditService(prisma); }

  /**
   * The lists, and which one each component uses. One that is off, or of an archived case type, is shown (`off`) while it
   * has its own list or components in work: it counts for both. `withStatus` is how many would be marked "Old list" after a change.
   */
  async setup(ctx: UserContext) {
    const [lists, components, open] = await Promise.all([
      loadStatusLists(this.prisma, ctx.tenantId),
      this.prisma.caseTypeComponent.findMany({
        where: { tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true, name: true, statusListId: true, isActive: true, caseType: { select: { name: true, status: true, deletedAt: true } } },
        orderBy: [{ caseType: { name: 'asc' } }, { displayOrder: 'asc' }, { name: 'asc' }],
      }),
      this.open(this.prisma, ctx.tenantId),
    ]);
    const n = new Map(open.map(o => [o.componentId, o])), off = (c: (typeof components)[number]) => !c.isActive || !!c.caseType.deletedAt || c.caseType.status === 'ARCHIVED';
    return {
      lists: lists.filter(l => !l.archived).map(({ archived: _, ...l }) => l),
      components: components.filter(c => !off(c) || c.statusListId || n.has(c.id))
        .map(c => ({ id: c.id, name: c.name, policyName: c.caseType.name, listId: c.statusListId, inWork: n.get(c.id)?.inWork ?? 0, withStatus: n.get(c.id)?.withStatus ?? 0, ...(off(c) && { off: true }) })),
    };
  }

  /** Components in work: chosen on a case that is there, and not completed. */
  private open(db: Db, tenantId: string) {
    return db.$queryRaw<{ componentId: string; inWork: number; withStatus: number }[]>`
      SELECT pc."componentId", count(*)::int AS "inWork", count(pc."statusId")::int AS "withStatus"
      FROM "DocCasePolicyComponent" pc
      JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."deletedAt" IS NULL
      JOIN "DocCase" c ON c.id = pc."caseId" AND c."tenantId" = pc."tenantId" AND c."deletedAt" IS NULL
      WHERE pc."tenantId" = ${tenantId}::uuid AND pc."deletedAt" IS NULL AND pc."processStatus" <> 'COMPLETED'
      GROUP BY 1`;
  }

  async createList(ctx: UserContext, body: Record<string, unknown>) {
    const name = readName(body.name);
    return this.write(ctx, async (tx) => {
      const l = await tx.componentStatusList.create({ data: { tenantId: ctx.tenantId, name } });
      await this.log(tx, ctx, 'COMPONENT_STATUS_LIST_CREATED', 'ComponentStatusList', l.id, 'CREATE', { name });
    });
  }

  /** Another name, the new default, or archived. One thing at a time. */
  async updateList(ctx: UserContext, id: string, body: Record<string, unknown>) {
    return this.write(ctx, async (tx) => {
      const list = await this.list(tx, ctx, id), save = (data: Prisma.ComponentStatusListUpdateInput) => tx.componentStatusList.update({ where: { id }, data });
      if (body.archived === true) {
        if (list.isDefault) throw new BusinessRuleViolationError('This is the default list. Make another list the default first.');
        const uses = await tx.caseTypeComponent.findMany({ where: { tenantId: ctx.tenantId, statusListId: id, deletedAt: null }, select: { name: true, caseType: { select: { name: true } } }, orderBy: { name: 'asc' } });
        if (uses.length) throw new BusinessRuleViolationError(`These components use it: ${uses.map(u => `${u.name} (${u.caseType.name})`).join(', ')}. Give them another list first.`);
        await save({ archivedAt: new Date() });
      } else if (body.isDefault === true) {
        if (list.isDefault) return;
        requireStatuses(list);
        await tx.componentStatusList.updateMany({ where: { tenantId: ctx.tenantId, isDefault: true }, data: { isDefault: false } });
        await save({ isDefault: true });
      } else await save({ name: readName(body.name) });
      await this.log(tx, ctx, 'COMPONENT_STATUS_LIST_UPDATED', 'ComponentStatusList', id, 'UPDATE',
        body.archived === true ? { archived: true } : body.isDefault === true ? { isDefault: true } : { name: readName(body.name) }, { name: list.name, isDefault: list.isDefault });
    });
  }

  /** Adds a status (`id` is null), or changes one: its text and moves, or only whether it is archived. */
  async saveStatus(ctx: UserContext, listId: string, id: string | null, body: Record<string, unknown>) {
    return this.write(ctx, async (tx) => {
      const list = await this.list(tx, ctx, listId), was = list.statuses.find(s => s.id === id);
      if (id && !was) throw new ResourceNotFoundError();
      if (body.archived === true && was) {
        const error = archiveError(list.statuses, was.id);
        if (error) throw new BusinessRuleViolationError(error);
        if (!was.archived) await tx.componentStatus.update({ where: { id: was.id }, data: { archivedAt: new Date() } });
        return this.log(tx, ctx, 'COMPONENT_STATUS_ARCHIVED', 'ComponentStatus', was.id, 'UPDATE', { name: was.name });
      }
      const text = (k: string) => { const v = body[k]; if (v !== undefined && typeof v !== 'string') throw new ValidationError(`${k} must be text.`); return v as string | undefined; };
      const flag = (k: string) => { const v = body[k]; if (v !== undefined && typeof v !== 'boolean') throw new ValidationError(`${k} must be true or false.`); return v as boolean | undefined; };
      const next: StatusRule = {
        id: was?.id ?? 'new', displayOrder: was?.displayOrder ?? 0,
        name: cleanName(text('name') ?? was?.name ?? ''), stage: (text('stage') ?? was?.stage ?? '') as Stage,
        autoNextId: body.autoNextId === undefined ? was?.autoNextId ?? null : body.autoNextId === null ? null : text('autoNextId')!,
        startsNextCycle: flag('startsNextCycle') ?? was?.startsNextCycle ?? false, finishes: flag('finishes') ?? was?.finishes ?? false,
        archived: flag('archived') ?? was?.archived ?? false,
      };
      if (!was || was.stage !== next.stage) next.displayOrder = Math.max(0, ...list.statuses.map(s => s.displayOrder)) + 1; // last of its stage
      const error = listError(was ? list.statuses.map(s => (s.id === was.id ? next : s)) : [...list.statuses, next], next);
      if (error) throw new ValidationError(error);
      const { id: _, archived, ...data } = next, row = { ...data, archivedAt: archived ? undefined : null };
      const saved = was ? await tx.componentStatus.update({ where: { id: was.id }, data: row }) : await tx.componentStatus.create({ data: { ...row, tenantId: ctx.tenantId, listId } });
      await this.log(tx, ctx, was ? 'COMPONENT_STATUS_UPDATED' : 'COMPONENT_STATUS_CREATED', 'ComponentStatus', saved.id, was ? 'UPDATE' : 'CREATE', { listId, ...data, archived }, was && { ...was });
    });
  }

  /** The new order of one list: every one of its statuses, once. */
  async order(ctx: UserContext, listId: string, ids: string[]) {
    return this.write(ctx, async (tx) => {
      const { statuses } = await this.list(tx, ctx, listId);
      if (ids.length !== statuses.length || new Set(ids).size !== ids.length || ids.some(id => !statuses.some(s => s.id === id))) throw new ConflictError();
      const at = new Map(statuses.map(s => [s.id, s.displayOrder]));
      for (const [i, id] of ids.entries()) if (at.get(id) !== i + 1) await tx.componentStatus.update({ where: { id }, data: { displayOrder: i + 1 } });
      await this.log(tx, ctx, 'COMPONENT_STATUS_ORDER_CHANGED', 'ComponentStatusList', listId, 'UPDATE', { order: ids });
    });
  }

  /** Which list a policy's component uses; null = the default. Components in work keep the status they have. */
  async useList(ctx: UserContext, componentId: string, listId: string | null) {
    return this.write(ctx, async (tx) => {
      const c = await tx.caseTypeComponent.findFirst({ where: { id: componentId, tenantId: ctx.tenantId, deletedAt: null }, select: { statusListId: true, name: true } });
      if (!c) throw new ResourceNotFoundError();
      if (listId) requireStatuses(await this.list(tx, ctx, listId));
      if (c.statusListId === listId) return;
      await tx.caseTypeComponent.update({ where: { id: componentId }, data: { statusListId: listId } });
      await this.log(tx, ctx, 'CASE_TYPE_COMPONENT_STATUS_LIST_CHANGED', 'CaseTypeComponent', componentId, 'UPDATE', { statusListId: listId }, { statusListId: c.statusListId });
    });
  }

  /** The firm's lists stay locked until everything is saved; a status change of a component waits for it (FOR SHARE). */
  private async write(ctx: UserContext, work: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ComponentStatusList" WHERE "tenantId" = ${ctx.tenantId}::uuid ORDER BY id FOR UPDATE`;
        await work(tx);
      }, TX);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new DuplicateResourceError('This name is used already.');
      throw e;
    }
    return this.setup(ctx);
  }

  private async list(tx: Prisma.TransactionClient, ctx: UserContext, id: string): Promise<ListRow> {
    const l = await tx.componentStatusList.findFirst({ where: { id, tenantId: ctx.tenantId, archivedAt: null }, ...LIST });
    if (!l) throw new ResourceNotFoundError();
    return listOf(l);
  }

  private log(tx: Prisma.TransactionClient, ctx: UserContext, eventType: string, entityType: string, entityId: string, operation: string, payload: Record<string, unknown>, beforeState?: Record<string, unknown>) {
    return this.audit.appendInTx(tx, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorIp: ctx.actorIp, actorUserAgent: ctx.actorUserAgent, eventType, entityType, entityId, operation, payload, ...(beforeState ? { beforeState } : {}) });
  }
}

function readName(v: unknown): string {
  const name = typeof v === 'string' ? cleanName(v) : '';
  if (!name) throw new ValidationError('Enter a name.');
  if (name.length > MAX_NAME) throw new ValidationError(`At most ${MAX_NAME} characters.`);
  return name;
}
/** A list nobody can choose from would leave its components without any status to choose. */
function requireStatuses(list: ListRow) {
  if (!list.statuses.some(s => !s.archived)) throw new BusinessRuleViolationError('Add a status to this list first.');
}
