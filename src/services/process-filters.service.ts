import { Prisma, PrismaClient } from '@prisma/client';
import { alike, clean, FilterRule, MAX_FILTER_NAME, MAX_FILTERS, MAX_PICKS, MAX_WORD, MAX_WORDS, tidyWords } from '../domain/process-filter';
import { BusinessRuleViolationError, ConflictError, DuplicateResourceError, ResourceNotFoundError, ValidationError } from '../types/exceptions';
import type { TenantContext } from './documentation.service';

export type Saved = FilterRule & { id: string };
type Db = PrismaClient | Prisma.TransactionClient;
const mineOnly = (ctx: TenantContext) => ({ tenantId: ctx.tenantId, userId: ctx.userId });

/** This person's own, in their order. Nobody else sees them. */
export async function listFilters(db: Db, ctx: TenantContext): Promise<Saved[]> {
  const rows = await db.processFilter.findMany({ where: mineOnly(ctx), orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: { id: true, name: true, words: true, picks: { select: { componentId: true } } } });
  return rows.map(f => ({ id: f.id, name: f.name, words: f.words, picks: f.picks.map(p => p.componentId) }));
}

/** What a page sent, as it is kept. Anything unusable is the caller's mistake, said in words. */
export function readRule(body: Record<string, unknown>, uuid: (v: unknown, message: string) => string, draft = false): FilterRule {
  const { name, words = [], picks = [] } = body;
  if (typeof name !== 'string') throw new ValidationError('Enter a name.');
  if (!Array.isArray(words) || words.some(w => typeof w !== 'string')) throw new ValidationError('The words must be a list of text.');
  if (!Array.isArray(picks)) throw new ValidationError('The components must be a list.');
  if (!draft && !alike(name)) throw new ValidationError('Enter a name.');
  const rule = { name: clean(name), words: tidyWords(words as string[]), picks: [...new Set(picks.map(p => uuid(p, 'Invalid component id.')))] };
  if (/[\u0000\p{Surrogate}]/u.test(rule.name + rule.words.join(''))) throw new ValidationError('This text cannot be saved.');
  if (rule.name.length > MAX_FILTER_NAME) throw new ValidationError(`The name can have at most ${MAX_FILTER_NAME} characters.`);
  if (rule.words.length > MAX_WORDS || rule.words.some(w => w.length > MAX_WORD)) throw new ValidationError(`At most ${MAX_WORDS} words, each with at most ${MAX_WORD} characters.`);
  if (rule.picks.length > MAX_PICKS) throw new ValidationError(`Tick at most ${MAX_PICKS} components.`);
  return rule;
}

export class ProcessFiltersService {
  constructor(private readonly prisma: PrismaClient) {}

  async create(ctx: TenantContext, rule: FilterRule): Promise<Saved> {
    return this.save(ctx, rule.name, async tx => {
      const all = await tx.processFilter.findMany({ where: mineOnly(ctx), select: { name: true, position: true } });
      if (all.length >= MAX_FILTERS) throw new BusinessRuleViolationError(`You can have at most ${MAX_FILTERS} filters. Delete one first.`);
      const f = await tx.processFilter.create({ data: { ...mineOnly(ctx), name: rule.name, nameKey: alike(rule.name), words: rule.words, position: Math.max(-1, ...all.map(a => a.position)) + 1 } });
      return this.pick(tx, ctx, f.id, rule);
    });
  }

  async update(ctx: TenantContext, id: string, rule: FilterRule): Promise<Saved> {
    return this.save(ctx, rule.name, async tx => {
      const { count } = await tx.processFilter.updateMany({ where: { id, ...mineOnly(ctx) }, data: { name: rule.name, nameKey: alike(rule.name), words: rule.words } });
      if (!count) throw new ResourceNotFoundError();
      await tx.processFilterPick.deleteMany({ where: { filterId: id, tenantId: ctx.tenantId } });
      return this.pick(tx, ctx, id, rule);
    });
  }

  async remove(ctx: TenantContext, id: string) {
    const { count } = await this.prisma.processFilter.deleteMany({ where: { id, ...mineOnly(ctx) } });
    if (!count) throw new ResourceNotFoundError();
    return { id };
  }

  /** The whole order at once. If a filter came or went in another window, the page has to look again. */
  async order(ctx: TenantContext, ids: string[]) {
    return this.locked(ctx, async tx => {
      const have = await tx.processFilter.findMany({ where: mineOnly(ctx), select: { id: true } });
      if (new Set(ids).size !== ids.length || have.length !== ids.length || have.some(f => !ids.includes(f.id))) throw new ConflictError();
      for (const [position, id] of ids.entries()) await tx.processFilter.updateMany({ where: { id, ...mineOnly(ctx) }, data: { position } });
      return listFilters(tx, ctx);
    });
  }

  private async pick(tx: Prisma.TransactionClient, ctx: TenantContext, filterId: string, rule: FilterRule): Promise<Saved> {
    if (rule.picks.length) {
      const known = await tx.caseTypeComponent.count({ where: { tenantId: ctx.tenantId, id: { in: rule.picks } } });
      if (known !== rule.picks.length) throw new ValidationError('A ticked component is not there any more. Close this window and open it again.');
      await tx.processFilterPick.createMany({ data: rule.picks.map(componentId => ({ tenantId: ctx.tenantId, filterId, componentId })) });
    }
    return { id: filterId, ...rule };
  }

  /** One person's changes one after another, so two windows cannot pass the limit or mix two orders. */
  private locked<T>(ctx: TenantContext, run: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`process-filters:${ctx.userId}`}, 0))`;
      return run(tx);
    });
  }

  private async save(ctx: TenantContext, name: string, run: (tx: Prisma.TransactionClient) => Promise<Saved>) {
    try { return await this.locked(ctx, run); } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new DuplicateResourceError(`You already have a filter called “${name}”.`);
      throw e;
    }
  }
}
