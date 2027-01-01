import { Prisma, PrismaClient, ComponentProcessStatus, DocCaseStatus, ProcessHandoffState } from '@prisma/client';
import { today as indiaToday } from '../domain/billing';
import { caseCodeOf, fileWithCode } from '../domain/caseNumber';
import { alike, FilterRule, matches, Named } from '../domain/process-filter';
import { assigneeDisplayName, ComponentAssignee, loadComponentAssignees } from '../utils/policy-assignment-shape';
import { listFilters, Saved } from './process-filters.service';
import { componentAssigneeWhere } from '../utils/process-eligibility.helper';
import { toKey } from './case-planning.dates';
import { extras } from './component-holder.service';
import { inWork, loadResults, statusView } from './component-status.service';
import { loadStatusLists } from './status-lists.service';
import type { TenantContext } from './documentation.service';

/** Every component of Process, one line each: the list, the figures beside it, and who and what they belong to. Reads only. */
const { sql, empty, join } = Prisma;
export const BUCKETS = ['incoming', 'processing', 'completed', 'returned', 'overdue'] as const;
export const STATES = ['open', 'late', 'today', 'week', 'undated', 'nobody', 'blocked', 'done', 'recent', 'not-started', 'in-progress'] as const;
export const SORTS = ['urgent', 'company', 'person', 'newest'] as const;
type State = (typeof STATES)[number];
export type BoardAsk = {
  /** Only what this person has. Always so for who may not see every case. */
  mine: boolean;
  bucket?: (typeof BUCKETS)[number]; state?: State; filterId?: string; /** null: nobody has it. */ person?: string | null; componentId?: string; caseId?: string;
  search?: string; sort: (typeof SORTS)[number]; page: number; pageSize: number;
  /** Sections (`group`) somebody has folded: counted in every figure, but without lines, so that a page stays full. */
  folded?: number[];
};

/**
 * Where a line stands, most urgent first: 0 overdue, 1 due in 7 days, 2 nobody has it and no dates, 3 needs dates, 4 waits for the case, 5 on track, 6 over.
 * In the list, 7 stands between 4 and 5: over, as all others of its case, while the case itself is not completed.
 */
const LAST = 6, CASE_OPEN = Prisma.raw('7'), OVER = Prisma.raw(`${LAST}`), RECENT_DAYS = 30, DAY = 86_400_000;
/** More clients than this under one search: the database compares the names itself. */
const MANY_NAMES = 2000;
const BUCKET: Record<(typeof BUCKETS)[number], Prisma.Sql> = {
  incoming: sql`status = 'PENDING_PROCESS_REVIEW'`, processing: sql`status = 'TRANSFERRED_TO_PROCESS' AND state <> 'COMPLETED'`, completed: sql`status = 'TRANSFERRED_TO_PROCESS' AND state = 'COMPLETED'`,
  returned: sql`status = 'RETURNED_TO_DOCUMENTATION'`, overdue: sql`"dueDate" < (now() AT TIME ZONE 'UTC')`,
};
/** What each state means, over the columns of `live`. The list and every figure use the same words. */
const STATE: Record<State, Prisma.Sql> = {
  open: sql`work`, late: sql`grp = 0`, today: sql`grp = 1 AND due = day`, week: sql`grp = 1`, undated: sql`work AND due IS NULL AND held`, nobody: sql`work AND NOT held`,
  blocked: sql`work AND blocked`, done: sql`grp = ${OVER} AND id IS NOT NULL`, recent: sql`recent`,
  'not-started': sql`work AND "processStatus" = 'NOT_STARTED'`, 'in-progress': sql`work AND "processStatus" = 'IN_PROGRESS'`,
};
const FIGURES = join([sql`count(*)::int AS n`, sql`count(*) FILTER (WHERE grp < ${OVER})::int AS "notOver"`, sql`count(*) FILTER (WHERE grp = 4)::int AS waiting`,
  ...(['open', 'late', 'today', 'week', 'undated', 'nobody', 'blocked', 'done', 'recent'] as const).map(s => sql`count(*) FILTER (WHERE ${STATE[s]})::int AS ${Prisma.raw(`"${s}"`)}`)]);
type Figures = Record<'n' | 'notOver' | 'waiting' | 'open' | 'late' | 'today' | 'week' | 'undated' | 'nobody' | 'blocked' | 'done' | 'recent', number>;
const NONE: Figures = { n: 0, notOver: 0, waiting: 0, open: 0, late: 0, today: 0, week: 0, undated: 0, nobody: 0, blocked: 0, done: 0, recent: 0 };
const add = (rows: Figures[]) => rows.reduce<Figures>((a, r) => { const t = { ...a }; for (const k of Object.keys(NONE) as (keyof Figures)[]) t[k] += r[k]; return t; }, NONE);

type Line = {
  id: string | null; caseId: string; componentId: string | null; assignedTo: string | null; processStatus: ComponentProcessStatus | null; statusId: string | null; statusVersion: number; claimCycle: number; statusChangedAt: string | null;
  proposedDate: string | null; actualDate: string | null; version: number | null; grp: number; caseNumber: string | null; status: DocCaseStatus; processHandoffState: ProcessHandoffState; owner: string | null;
  company: string | null; firstName: string; lastName: string; papers: (string | null)[] | null;
};

/**
 * The firm's id written into the question, not sent beside it. Sent beside it, PostgreSQL makes one plan for every firm after the
 * fifth time, for a firm of average size, and a large firm then waits many seconds. Only an id can come through here. The day and
 * the numbers below are written in too: the server works them out itself, and sent beside it they double the time of a large firm.
 */
const firm = (id: string) => {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Not an id.');
  return Prisma.raw(`'${id}'::uuid`);
};

const int = (n: number) => Prisma.raw(String(Math.trunc(n)));

export class ComponentBoardService {
  constructor(private readonly prisma: PrismaClient) {}

  /** The names a filter or a search is held against. A few hundred at most, so this is never asked of every client's rows. */
  async names(tenantId: string): Promise<(Named & { off: boolean; statusListId: string | null })[]> {
    const rows = await this.prisma.caseTypeComponent.findMany({
      where: { tenantId, deletedAt: {} }, select: { id: true, name: true, statusListId: true, isActive: true, deletedAt: true, caseType: { select: { name: true, status: true, deletedAt: true } } },
      orderBy: [{ caseType: { name: 'asc' } }, { displayOrder: 'asc' }, { name: 'asc' }],
    });
    return rows.map(c => ({ id: c.id, name: c.name, policyName: c.caseType.name, statusListId: c.statusListId, off: !c.isActive || !!c.deletedAt || !!c.caseType.deletedAt || c.caseType.status === 'ARCHIVED' }));
  }

  /**
   * Every component on a case that Process sees, and one line (without an id) for each case that has none. The firm is read
   * once: the list, its page and all figures are taken from these lines, so what is asked for never changes how they are read.
   * `able`: who can do this work today. What somebody else still has, somebody who left for example, counts as held by nobody.
   */
  private live(tenantId: string, mine: string | null, able?: string[]) {
    const today = indiaToday(), day = Prisma.raw(`'${toKey(today)}'::date`);
    // Midnight in India, 30 days ago.
    const since = Prisma.raw(`'${new Date(today.getTime() - RECENT_DAYS * DAY - 5.5 * 3_600_000).toISOString()}'::timestamp`);
    return sql`blocked AS MATERIALIZED (
      SELECT DISTINCT l."policyComponentId" AS id FROM "DocCaseDocument" x
      JOIN "DocCaseDocumentComponentSource" l ON l."documentId" = x.id AND l."tenantId" = x."tenantId" AND l."deletedAt" IS NULL
      WHERE x."tenantId" = ${firm(tenantId)} AND x."processRequirementStatus" = 'BLOCKED' AND x."deletedAt" IS NULL
    ), live AS MATERIALIZED (
      SELECT *, CASE WHEN "processStatus" = 'COMPLETED' OR state = 'COMPLETED' THEN ${OVER} WHEN NOT work THEN 4
        WHEN due < day THEN 0 WHEN due <= day + 7 THEN 1 WHEN due IS NOT NULL THEN 5 WHEN NOT held THEN 2 ELSE 3 END AS grp
      FROM (
        SELECT pc.id, pc."componentId", pc."assignedTo", pc."processStatus", pc."statusId", COALESCE(d."proposedDate", d."actualDate") AS due, ${day} AS day, b.id IS NOT NULL AS blocked,
          ${!able ? sql`pc."assignedTo" IS NOT NULL` : able.length ? sql`COALESCE(pc."assignedTo" IN (${join(able.map(firm))}), false)` : sql`false`} AS held,
          dc.id AS "caseId", dc."leadId", dc."caseNumber", dc."caseCode", dc.status, dc."processHandoffState" AS state, dc."dueDate", dc."processHandoffAt",
          pc.id IS NOT NULL AND dc.status = 'TRANSFERRED_TO_PROCESS' AND dc."processHandoffState" = 'ACCEPTED' AND pc."processStatus" <> 'COMPLETED' AS work,
          pc."processStatus" = 'COMPLETED' AND pc."statusChangedAt" >= ${since} AS recent,
          COALESCE(pc."statusChangedAt", dc."processCompletedAt") AS ended
        FROM "DocCase" dc
        ${mine ? sql`JOIN` : sql`LEFT JOIN`} ("DocCasePolicyComponent" pc
          JOIN "DocCasePolicyAssignment" pa ON pa.id = pc."policyAssignmentId" AND pa."tenantId" = pc."tenantId" AND pa."deletedAt" IS NULL)
          ON pc."caseId" = dc.id AND pc."tenantId" = dc."tenantId" AND pc."deletedAt" IS NULL ${mine ? sql`AND pc."assignedTo" = ${mine}::uuid` : empty}
        LEFT JOIN "ComponentDeadline" d ON d."selectionId" = pc.id AND d."tenantId" = pc."tenantId" AND d."closedAt" IS NULL
        LEFT JOIN blocked b ON b.id = pc.id
        WHERE dc."tenantId" = ${firm(tenantId)} AND dc."deletedAt" IS NULL AND ${mine ? sql`dc.status = 'TRANSFERRED_TO_PROCESS'` : sql`dc.status IN ('PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS', 'RETURNED_TO_DOCUMENTATION')`}
      ) one
    )`;
  }

  /** What was typed, as one condition. Names are looked up first, each in its own small list or by its index. */
  private async searched(tenantId: string, typed: string, names: Named[]) {
    const q = alike(typed), plain = (v: string) => v.replace(/[\\%_]/g, '\\$&'), has = `%${plain(typed)}%`, words = typed.split(/\s+/), like = (v: string) => ({ contains: plain(v), mode: 'insensitive' as const }); // Prisma lets % and _ through as "anything"
    const called = (Lead: 'lead' | 'user'): (Prisma.LeadWhereInput & Prisma.UserWhereInput)[] => [
      { firstName: like(typed) }, { lastName: like(typed) }, ...(Lead === 'lead' ? [{ company: like(typed) }] as object[] : []),
      ...words.slice(1).map((_, i) => ({ AND: [{ firstName: like(words.slice(0, i + 1).join(' ')) }, { lastName: like(words.slice(i + 1).join(' ')) }] })),
    ];
    const [leads, people, statuses] = await Promise.all([
      typed.length < 3 ? null : this.prisma.lead.findMany({ where: { tenantId, deletedAt: {}, OR: called('lead') }, select: { id: true }, take: MANY_NAMES + 1 }),
      this.prisma.user.findMany({ where: { tenantId, deletedAt: {}, OR: called('user') }, select: { id: true } }),
      this.prisma.componentStatus.findMany({ where: { tenantId, name: like(typed) }, select: { id: true } }),
    ]);
    const code = caseCodeOf(typed), codes = code ? fileWithCode(code) : [];
    const parts = names.filter(n => alike(n.name).includes(q) || alike(n.policyName).includes(q)).map(n => n.id);
    return sql`(${join([
      sql`"caseNumber" ILIKE ${has}`,
      ...codes.map(c => ('caseCode' in c ? sql`"caseCode" = ${c.caseCode}` : sql`"caseNumber" = ${c.caseNumber}`)),
      leads && leads.length <= MANY_NAMES ? sql`"leadId" = ANY(${leads.map(l => l.id)}::uuid[])`
        : sql`"leadId" IN (SELECT id FROM "Lead" WHERE "tenantId" = ${firm(tenantId)} AND (company ILIKE ${has} OR "firstName" ILIKE ${has} OR "lastName" ILIKE ${has}))`,
      sql`"componentId" = ANY(${parts}::uuid[])`, sql`"assignedTo" = ANY(${people.map(p => p.id)}::uuid[])`, sql`"statusId" = ANY(${statuses.map(x => x.id)}::uuid[])`,
    ], ' OR ')})`;
  }

  /** A firm without the work on components, or with the old deadline rules, has its own lists. */
  private async keepsOldLists(tenantId: string) {
    const s = await this.prisma.tenantSettings.findUnique({ where: { tenantId }, select: { caseOperationsEngineEnabled: true, deadlinesSince: true } });
    return !s?.caseOperationsEngineEnabled || (extras.on && !!s.deadlinesSince);
  }

  /** Whether this person can have components at all, as for GET /process/components/mine. */
  private mayHave = async (ctx: TenantContext) => !!(await this.prisma.user.findFirst({ where: { id: ctx.userId, ...componentAssigneeWhere(ctx.tenantId) }, select: { id: true } }));

  private able = async (tenantId: string) => (await this.prisma.user.findMany({ where: componentAssigneeWhere(tenantId), select: { id: true } })).map(u => u.id);

  async list(ctx: TenantContext, ask: BoardAsk) {
    const { tenantId } = ctx, mine = ask.mine ? ctx.userId : null;
    const [old, names, filters, may, lists, able] = await Promise.all([this.keepsOldLists(tenantId), this.names(tenantId), listFilters(this.prisma, ctx), mine ? this.mayHave(ctx) : true, loadStatusLists(this.prisma, tenantId), mine ? undefined : this.able(tenantId)]);
    if (old) return { oldLists: true as const };
    const { pageSize } = ask, own = ask.filterId === undefined ? undefined : filters.find(f => f.id === ask.filterId);
    const nothing = { rows: [], total: 0, components: 0, cases: 0, groups: {}, page: 1, pageSize };
    if (!may) return { ...nothing, counts: NONE, filters: filters.map(f => ({ ...f, count: 0 })) };

    const found = ask.search ? await this.searched(tenantId, ask.search, names) : null;
    const where = join([
      // A case without components has a line of its own, unless the question is about components.
      mine || ask.state || ask.filterId || ask.componentId || ask.person !== undefined ? sql`id IS NOT NULL` : sql`true`,
      ...(ask.state ? [sql`(${STATE[ask.state]})`] : mine ? [sql`grp < ${OVER}`] : []), ...(ask.bucket ? [sql`(${BUCKET[ask.bucket]})`] : []), ...(found ? [found] : []),
      ...(ask.caseId ? [sql`"caseId" = ${ask.caseId}::uuid`] : []), ...(ask.componentId ? [sql`"componentId" = ${ask.componentId}::uuid`] : []),
      ...(ask.person === undefined ? [] : [ask.person === null ? sql`"assignedTo" IS NULL` : sql`"assignedTo" = ${ask.person}::uuid`]),
      ...(ask.filterId === undefined ? [] : [sql`"componentId" = ANY(${own ? [...matches(own, names)] : []}::uuid[])`]),
    ], ' AND ');
    // Only for who sees whole cases: the case waits for somebody to complete it.
    const shelf = mine ? sql`grp` : sql`CASE WHEN grp = ${OVER} AND id IS NOT NULL AND status = 'TRANSFERRED_TO_PROCESS' AND state = 'ACCEPTED' AND "caseId" NOT IN (SELECT "caseId" FROM live WHERE work) THEN ${CASE_OPEN} ELSE grp END`;
    const urgent = sql`CASE shelf WHEN ${CASE_OPEN} THEN 4.5 ELSE shelf END, CASE WHEN grp < ${OVER} THEN due END NULLS LAST, CASE WHEN grp = ${OVER} THEN ended END DESC NULLS LAST, "processHandoffAt" NULLS LAST, "caseId", id`;
    const order = { urgent, company: sql`lower(firm) NULLS LAST, ${urgent}`, person: sql`"assignedTo" IS NOT NULL, lower(who), "assignedTo", ${urgent}`, newest: sql`"processHandoffAt" DESC NULLS LAST, "caseId", ${urgent}` }[ask.sort];
    const named = { urgent: empty, newest: empty, company: sql`JOIN (SELECT id AS "firmId", company AS firm FROM "Lead" WHERE "tenantId" = ${firm(tenantId)}) f ON "firmId" = "leadId"`,
      person: sql`LEFT JOIN (SELECT id AS "whoId", concat_ws(' ', "firstName", "lastName") AS who FROM "User" WHERE "tenantId" = ${firm(tenantId)}) u ON "whoId" = "assignedTo"` }[ask.sort];

    const open = ask.folded?.length ? sql`shelf NOT IN (${join(ask.folded.map(int))})` : sql`true`;

    const [{ groups, whole, rows, figures }] = await this.prisma.$queryRaw<[{ groups: { grp: number; n: number }[] | null; whole: { n: number; open: number; parts: number; cases: number }; rows: Line[] | null; figures: (Figures & { componentId: string })[] | null }]>`
      WITH ${this.live(tenantId, mine, able)}, shown AS MATERIALIZED (SELECT *, ${shelf} AS shelf FROM live WHERE ${where}),
      page AS (SELECT *, row_number() OVER () AS place FROM (SELECT id, "caseId", "leadId", shelf AS grp FROM shown ${named} WHERE ${open} ORDER BY ${order} LIMIT ${int(pageSize)} OFFSET (SELECT least(${int(ask.page - 1)}, greatest(0, count(*) - 1) / ${int(pageSize)}) * ${int(pageSize)} FROM shown WHERE ${open})) o)
      SELECT (SELECT json_agg(g) FROM (SELECT shelf AS grp, count(*)::int AS n FROM shown GROUP BY 1) g) AS groups,
        (SELECT row_to_json(t) FROM (SELECT count(*)::int AS n, count(*) FILTER (WHERE ${open})::int AS open, count(id)::int AS parts, (SELECT count(*)::int FROM (SELECT DISTINCT "caseId" FROM shown) c) AS cases FROM shown) t) AS whole,
        (SELECT json_agg(f) FROM (SELECT "componentId", ${FIGURES} FROM live WHERE id IS NOT NULL ${ask.caseId ? sql`AND "caseId" = ${ask.caseId}::uuid` : empty} GROUP BY 1) f) AS figures,
        (SELECT json_agg(r ORDER BY r.place) FROM (
          SELECT p.id, p."caseId", p.grp, p.place, pc."componentId", pc."assignedTo", pc."processStatus", pc."statusId", pc."statusVersion", pc."claimCycle", pc."statusChangedAt", d."proposedDate", d."actualDate", d.version,
            dc."caseNumber", dc.status, dc."processHandoffState", dc."processAssignedTo" AS owner, l.company, l."firstName", l."lastName", (
            SELECT json_agg(x."processRequirementStatus") FROM "DocCaseDocument" x WHERE x."tenantId" = ${firm(tenantId)} AND x."deletedAt" IS NULL AND x.id IN (
              SELECT k."documentId" FROM "DocCaseDocumentComponentSource" k WHERE k."policyComponentId" = p.id AND k."tenantId" = ${firm(tenantId)} AND k."deletedAt" IS NULL)) AS papers
          FROM page p
          JOIN "DocCase" dc ON dc.id = p."caseId" AND dc."tenantId" = ${firm(tenantId)}
          JOIN "Lead" l ON l.id = p."leadId" AND l."tenantId" = ${firm(tenantId)}
          LEFT JOIN "DocCasePolicyComponent" pc ON pc.id = p.id AND pc."tenantId" = ${firm(tenantId)}
          LEFT JOIN "ComponentDeadline" d ON d."selectionId" = p.id AND d."tenantId" = ${firm(tenantId)} AND d."closedAt" IS NULL) r) AS rows`;
    const page = Math.min(ask.page, Math.max(1, Math.ceil(whole.open / pageSize))); // a page that is gone shows the last one
    const lines = rows ?? [], each = figures ?? [];
    const parts = lines.filter((r): r is Line & { id: string; componentId: string; processStatus: ComponentProcessStatus } => !!r.id);
    const [people, results] = await Promise.all([
      loadComponentAssignees(this.prisma, tenantId, lines.flatMap(r => [r.assignedTo, r.id ? null : r.owner]).filter((x): x is string => !!x)),
      loadResults(this.prisma, tenantId, parts.map(r => ({ id: r.id, processStatus: r.processStatus, statusChangedAt: r.statusChangedAt ? new Date(`${r.statusChangedAt}Z`) : null }))),
    ]);
    const nameOf = new Map(names.map(n => [n.id, n]));
    return {
      rows: lines.map(r => {
        const n = r.componentId ? nameOf.get(r.componentId) : undefined, papers = r.papers ?? [];
        return {
          group: r.grp,
          case: { id: r.caseId, caseNumber: r.caseNumber, company: r.company, contact: [r.firstName, r.lastName].filter(Boolean).join(' '), status: r.status, state: r.processHandoffState },
          ...(r.id && r.processStatus ? {
            selectionId: r.id, componentId: r.componentId!, componentName: n?.name ?? '', policyName: n?.policyName ?? '', processStatus: r.processStatus,
            assignee: person(people, r.assignedTo),
            papers: { received: papers.filter(p => p === 'RECEIVED_BY_PROCESS').length, blocked: papers.filter(p => p === 'BLOCKED').length, total: papers.length },
            deadline: r.actualDate ? { actualDate: r.actualDate, proposedDate: r.proposedDate, version: r.version! } : null,
            ...statusView(lists, { id: r.id, processStatus: r.processStatus, statusId: r.statusId, statusVersion: r.statusVersion, claimCycle: r.claimCycle, statusChangedAt: null, component: { statusListId: n?.statusListId ?? null } }, inWork(r), results.get(r.id)),
          } : { owner: person(people, r.owner) }),
        };
      }),
      total: whole.n, components: whole.parts, cases: whole.cases, groups: Object.fromEntries((groups ?? []).map(g => [g.grp, g.n])), page, pageSize, ...(ask.folded && { folded: ask.folded }),
      counts: add(each),
      filters: this.counted(filters, names, each, !!mine),
    };
  }

  /** Open, late, due, undated, blocked and finished components: of each person, and of each component. */
  async tracking(ctx: TenantContext) {
    const { tenantId } = ctx;
    const [old, names, able] = await Promise.all([this.keepsOldLists(tenantId), this.names(tenantId), this.able(tenantId)]);
    if (old) return { oldLists: true as const };
    const figures = await this.prisma.$queryRaw<(Figures & { componentId: string; assignedTo: string | null })[]>`WITH ${this.live(tenantId, null, able)} SELECT "assignedTo", "componentId", ${FIGURES} FROM live WHERE id IS NOT NULL GROUP BY 1, 2`;
    const people = await loadComponentAssignees(this.prisma, tenantId, figures.map(f => f.assignedTo).filter((x): x is string => !!x)), nameOf = new Map(names.map(n => [n.id, n]));
    const by = <K extends string | null>(key: (f: (typeof figures)[number]) => K) => {
      const of = new Map<K, Figures[]>();
      for (const f of figures) if (f.open || f.recent) { const k = key(f), had = of.get(k); if (had) had.push(f); else of.set(k, [f]); }
      return [...of].map(([key, rows]) => ({ key, ...add(rows) }));
    };
    const worst = (a: { late: number; name: string; note?: string }, b: typeof a) => b.late - a.late || a.name.localeCompare(b.name) || (a.note ?? '').localeCompare(b.note ?? '');
    return {
      total: add(figures),
      people: by(f => f.assignedTo).map(f => { const p = person(people, f.key); return { ...f, name: p?.name ?? '', ...(p?.left && { left: true as const }) }; }).sort((a, b) => Number(a.key !== null) - Number(b.key !== null) || worst(a, b)),
      components: by(f => f.componentId).map(f => ({ ...f, name: nameOf.get(f.key)?.name ?? '', note: nameOf.get(f.key)?.policyName ?? '' })).sort(worst),
    };
  }

  /** What a filter would show, before it is saved: how many components, in how many cases, and which ones. */
  async tryFilter(ctx: TenantContext, rule: FilterRule, mine: boolean) {
    const names = await this.names(ctx.tenantId), ids = [...matches(rule, names)];
    const rows = !ids.length || (mine && !(await this.mayHave(ctx))) ? [] : await this.prisma.$queryRaw<{ componentId: string | null; n: number; cases: number }[]>`
      WITH ${this.live(ctx.tenantId, mine ? ctx.userId : null)}
      SELECT "componentId", count(*)::int AS n, count(DISTINCT "caseId")::int AS cases FROM live WHERE "componentId" = ANY(${ids}::uuid[]) ${mine ? sql`AND grp < ${OVER}` : empty} GROUP BY GROUPING SETS (("componentId"), ())`;
    const whole = rows.find(r => r.componentId === null), found = new Set(rows.map(r => r.componentId));
    return { components: whole?.n ?? 0, cases: whole?.cases ?? 0, names: [...new Set(names.filter(n => found.has(n.id)).map(n => n.name))] };
  }

  private counted(filters: Saved[], names: Named[], figures: (Figures & { componentId: string })[], mine: boolean) {
    return filters.map(f => { const ids = matches(f, names); return { ...f, count: figures.reduce((n, c) => n + (ids.has(c.componentId) ? (mine ? c.notOver : c.n) : 0), 0) }; });
  }
}

const person = (people: Map<string, ComponentAssignee>, id: string | null) => {
  const p = id ? people.get(id) : undefined;
  return p ? { id: p.id, name: assigneeDisplayName(p), ...(!p.eligible && { left: true as const }) } : null;
};
