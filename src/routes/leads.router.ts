import { Router, Request, Response, NextFunction } from 'express';
import {
  PrismaClient,
  LeadStatus,
  LeadSource,
  LeadStage,
  LeadPriority,
  OpportunityCurrency,
  UserStatus,
  Prisma,
} from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { LeadService, FOLLOW_UP_REQUIRED_STAGES } from '../services/lead.service';
import { ValidationError, ResourceNotFoundError, AuthorizationError } from '../types/exceptions';
import { checkCustomValue } from '../utils/custom-field-value';
import { checkImportRateLimit, checkBulkOperationLimit } from '../services/auth/RateLimitService';
import { buildOwnerFilter, buildAssigneeConjuncts, isOrganizationAdmin, ScopeType } from '../utils/scope.helper';
import { leadReadableViaCase, leadViaVisibleCaseWhere } from '../utils/doc-case-visibility.helper';
import { assertLeadInScope, leadOwnerFilter } from '../utils/lead-scope.helper';
import { phoneSearchCondition } from '../utils/phone-search.util';
import { normalizePhone } from '../utils/phone.util';
import { logger } from '../utils/logger';
import { setLeadFollowUp, withFollowUp } from '../utils/follow-up.helper';
import { dealWhere, DEAL_FILTERS, DealFilter } from '../utils/deal.helper';

/** Shared owner select — used by list GET enrichment and PUT response.
 *  Changing this here changes both; shapes cannot drift. */
export const OWNER_SELECT = { id: true, firstName: true, lastName: true } as const;

/** Response of GET /bulk-assign/documentation-assignees (consumed by the Documentation assign UI).
 *  `departmentId` is the resolved Documentation department id for AUTO distribution — the backend is
 *  the single source of truth for it, so the frontend never re-implements the name heuristic. */
export interface DocumentationAssigneesResponse {
  departmentId: string | null;
  users: Array<{ id: string; firstName: string | null; lastName: string | null; email: string }>;
}

/**
 * Import note routing — single source of truth for how an imported row's note is stored.
 * One entry point for notes = the leadNote table. A note ≤500 chars becomes a real leadNote row;
 * an oversize note (>500, won't fit VARCHAR(500)) is preserved verbatim in the legacy Lead.notes
 * column for the backfill's oversize/manual-review bucket — never truncated, never silently dropped.
 */
export function routeImportNote(rawNotes?: string | null): { legacyColumn: string | null; noteContent: string | null } {
  const trimmed = rawNotes?.trim();
  if (!trimmed) return { legacyColumn: null, noteContent: null };
  if (trimmed.length > 500) return { legacyColumn: rawNotes as string, noteContent: null };
  return { legacyColumn: null, noteContent: trimmed };
}

/** Create the leadNote row for an imported note (≤500), atomically within the caller's transaction. */
export async function createImportNote(
  tx: Prisma.TransactionClient,
  tenantId: string,
  leadId: string,
  userId: string,
  rawNotes?: string | null,
): Promise<void> {
  const { noteContent } = routeImportNote(rawNotes);
  if (noteContent) {
    await tx.leadNote.create({ data: { tenantId, leadId, authorId: userId, content: noteContent, source: 'user' } });
  }
}

/**
 * Every number associated with a lead EXCEPT the primary (`lead.phone`, which keeps
 * its own export column). Deduped by normalized form across contact phones and the
 * LeadPhone history; the original human-readable string is what we return. Pure —
 * exported for unit testing the dedupe / primary-exclusion contract.
 */
export function buildAdditionalPhones(
  l: { phone: string | null; contacts?: Array<{ phone: string | null }>; phones?: Array<{ phoneOriginal: string | null }> },
): string[] {
  const seen = new Set<string>();
  const primaryKey = l.phone ? (normalizePhone(l.phone) || l.phone.trim()) : null;
  if (primaryKey) seen.add(primaryKey);
  const out: string[] = [];
  const consider = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const key = normalizePhone(trimmed) || trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const c of l.contacts ?? []) consider(c.phone);
  for (const p of l.phones ?? []) consider(p.phoneOriginal);
  return out;
}

export function createLeadsRouter(prisma: PrismaClient): Router {
  const router = Router();
  const leadService = new LeadService(prisma);

  // Reject malformed :id params before they reach a lookup. Without this, a path
  // like /api/v1/leads/stats matched GET /:id with id="stats" and a non-UUID
  // lookup threw → HTTP 500. Now it's a clean 404 (audit S-11).
  const LEAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  router.param('id', (_req: Request, _res: Response, next: NextFunction, id: string) => {
    if (!LEAD_ID_RE.test(id)) return next(new ResourceNotFoundError());
    next();
  });

  /** ?deal= — the Overview card filter (utils/deal.helper), as an AND conjunct. */
  const dealConjuncts = (req: Request): Prisma.LeadWhereInput[] => {
    const deal = req.query.deal;
    if (!deal) return [];
    if (!DEAL_FILTERS.includes(deal as DealFilter)) {
      throw new ValidationError(`deal must be one of: ${DEAL_FILTERS.join(', ')}`);
    }
    return [dealWhere((req as AuthenticatedRequest).user.tenantId, deal as DealFilter)];
  };

  /** More clients than this found through a contact or an earlier number: too many to list by ID, so the database compares them itself. */
  const MANY_FOUND = 2000;

  // Shared filter parsing for GET / (list) and GET /export — single source of
  // truth for status/stage/assignee/role/search so both endpoints always agree.
  const buildLeadFilterWhere = async (req: Request): Promise<Prisma.LeadWhereInput> => {
    const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;
    const status = req.query.status as LeadStatus | undefined;
    const stage = req.query.stage as LeadStage | undefined;
    const source = req.query.source as LeadSource | undefined;
    const priority = req.query.priority as LeadPriority | undefined;
    const ownerId = req.query.ownerId as string | undefined;
    const roleId = req.query.roleId as string | undefined;
    const search = req.query.search as string | undefined;

    if (status && !Object.values(LeadStatus).includes(status)) {
      throw new ValidationError(
        `status must be one of: ${Object.values(LeadStatus).join(', ')}`
      );
    }
    if (stage && !Object.values(LeadStage).includes(stage)) {
      throw new ValidationError(
        `stage must be one of: ${Object.values(LeadStage).join(', ')}`
      );
    }
    // source/priority power the Filters panel (audit S-03). Previously `source`
    // was accepted by the client but silently ignored here.
    if (source && !Object.values(LeadSource).includes(source)) {
      throw new ValidationError(
        `source must be one of: ${Object.values(LeadSource).join(', ')}`
      );
    }
    if (priority && !Object.values(LeadPriority).includes(priority)) {
      throw new ValidationError(
        `priority must be one of: ${Object.values(LeadPriority).join(', ')}`
      );
    }

    const ownerFilter = await buildOwnerFilter(
      (scope ?? 'OWN') as ScopeType,
      userId,
      teamId,
      departmentId,
      prisma,
      true  // Lead has managerId; include delegation-chain visibility in OWN scope
    );

    const whereClause: Prisma.LeadWhereInput = {
      tenantId,
      deletedAt: { equals: null },
      ...ownerFilter,
    };

    if (status) whereClause.status = status;
    if (stage) whereClause.stage = stage;
    if (source) whereClause.source = source;
    if (priority) whereClause.priority = priority;

    // Role/assignee narrowing goes through AND so it composes with — and can
    // never widen — the scope's ownerFilter above.
    const conjuncts = [...dealConjuncts(req), ...await buildAssigneeConjuncts(ownerId, roleId, tenantId, prisma)];

    if (search) {
      const textConditions: Prisma.LeadWhereInput[] = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { company: { contains: search, mode: 'insensitive' } },
      ];
      // Keep legacy fallback for raw substring match on lead.phone
      textConditions.push({ phone: { contains: search, mode: 'insensitive' } });
      // M8/C4: Search matches contact phone/email (semi-join, no row duplication)
      // Asked first, each table by itself: as part of the lists below, a look at contacts and earlier numbers keeps the
      // database from using the indexes on names. Under three letters the indexes cannot help either.
      const inContact: Prisma.ContactWhereInput = { tenantId, deletedAt: null, OR: [
        { phone: { contains: search, mode: 'insensitive' } }, { email: { contains: search, mode: 'insensitive' } },
      ] };
      const phoneCond = phoneSearchCondition(search, tenantId);
      const found = search.length < 3 ? null : (await Promise.all([
        prisma.contact.findMany({ where: { ...inContact, leadId: { not: null } }, select: { leadId: true }, take: MANY_FOUND + 1 }),
        phoneCond ? prisma.leadPhone.findMany({ where: phoneCond.phones!.some, select: { leadId: true }, take: MANY_FOUND + 1 }) : [],
      ])).flat();
      if (!found || found.length > MANY_FOUND) textConditions.push({ contacts: { some: inContact } }, ...(phoneCond ? [phoneCond] : []));
      else textConditions.push({ id: { in: [...new Set(found.map(f => f.leadId!))] } });
      // Through AND, never `whereClause.OR =`: the OWN scope is itself a top-level OR
      // (ownerId | managerId) and assigning OR here replaced it, so any search returned
      // every lead in the tenant.
      conjuncts.push({ OR: textConditions });
    }
    if (conjuncts.length > 0) whereClause.AND = conjuncts;

    return whereClause;
  };

  // ─── POST /api/v1/leads ───────────────────────────────────────────
  router.post(
    '/',
    authMiddleware,
    permissionMiddleware('lead:create'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const {
          firstName,
          lastName,
          email,
          phone,
          company,
          source,
          notes,
          ownerId,
          score,
          stage,
          followUpDate,
          expectedValue,
          priority,
          expectedCloseDate,
          country,
          state,
          city,
          area,
          postalCode,
          freeformAddress,
          customFieldValues,
          tagNames,
        } = req.body as {
          firstName: string;
          lastName: string;
          email?: string;
          phone?: string;
          company?: string;
          source?: LeadSource;
          notes?: string;
          ownerId?: string;
          score?: number;
          stage?: LeadStage;
          followUpDate?: string | null;
          expectedValue?: number | string;
          priority?: LeadPriority;
          expectedCloseDate?: string;
          country?: string;
          state?: string;
          city?: string;
          area?: string;
          postalCode?: string;
          freeformAddress?: string;
          customFieldValues?: Array<{ fieldId: string; value: string | null }>;
          tagNames?: string[];
        };

        if (!firstName || !lastName) {
          throw new ValidationError('firstName and lastName are required.');
        }

        // A new lead must be reachable — require at least an email or a phone
        // (audit S-10). Mirrors the create-form rule; enforced here so the API
        // can't be used to bypass it. Update (PUT) stays lenient so legacy leads
        // with neither remain editable.
        if ((!email || !email.trim()) && (!phone || !phone.trim())) {
          throw new ValidationError('Provide at least an email or a phone number.');
        }

        if (Array.isArray(customFieldValues)) {
          if (customFieldValues.length > 50) throw new ValidationError('Maximum 50 custom field values per lead.');
          for (const v of customFieldValues) {
            if (typeof v.value === 'string' && v.value.length > 1000) throw new ValidationError('Custom field value must be 1,000 characters or fewer.');
          }
        }

        if (stage && !Object.values(LeadStage).includes(stage)) {
          throw new ValidationError(
            `stage must be one of: ${Object.values(LeadStage).join(', ')}`
          );
        }

        if (priority && !Object.values(LeadPriority).includes(priority)) {
          throw new ValidationError(
            `priority must be one of: ${Object.values(LeadPriority).join(', ')}`
          );
        }

        // "" = no owner. A non-admin may only own its own lead (no owner given → creator owns it,
        // else it vanishes from them); naming anyone else is a 403. Organization Admin may set any owner.
        const isAdmin = await isOrganizationAdmin(prisma, userId);
        if (!isAdmin && ownerId && ownerId !== userId) throw new AuthorizationError();

        const lead = await leadService.createLead(
          { tenantId, userId },
          {
            firstName,
            lastName,
            email,
            phone,
            company,
            source,
            notes,
            ownerId: ownerId || (isAdmin ? undefined : userId),
            score,
            stage,
            followUpDate,
            expectedValue,
            priority,
            expectedCloseDate,
            country,
            state,
            city,
            area,
            postalCode,
            freeformAddress,
            customFieldValues: Array.isArray(customFieldValues) ? customFieldValues : undefined,
            tagNames: Array.isArray(tagNames) ? tagNames : undefined,
          }
        );

        res.status(201).json({ data: withFollowUp(lead) });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/check-duplicates ──────────────────────────
  // Must be defined before /:id to avoid route conflict
  router.get(
    '/check-duplicates',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        const { email, phone, company, firstName, lastName, excludeId } = req.query as {
          email?: string;
          phone?: string;
          company?: string;
          firstName?: string;
          lastName?: string;
          excludeId?: string;
        };

        const duplicates = await leadService.checkDuplicates(
          { tenantId, userId: (req as AuthenticatedRequest).user.userId },
          { email, phone, company, firstName, lastName, excludeId },
          await leadOwnerFilter((req as AuthenticatedRequest).user, prisma)
        );

        res.json({ data: duplicates });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/deleted ──────────────────────────────────
  // Must be defined before /:id to avoid route conflict
  router.get(
    '/deleted',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
        const pageSize = req.query.pageSize ? parseInt(req.query.pageSize as string, 10) : 50;
        if (page < 1 || isNaN(page)) throw new ValidationError('page must be a positive integer.');
        if (pageSize < 1 || pageSize > 200 || isNaN(pageSize)) throw new ValidationError('pageSize must be between 1 and 200.');
        const result = await leadService.listDeleted(
          { tenantId, userId }, page, pageSize, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma),
        );
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // Leads a caller may assign: its own lead view, plus leads reached through a Documentation case
  // it can see (the Documentation queue's Assign action, e.g. a handed-off lead still owned by Sales).
  // Any other id is skipped, never assigned.
  const assignableLeadWhere = async (user: AuthenticatedRequest['user']): Promise<Prisma.LeadWhereInput> => {
    const own = await leadOwnerFilter(user, prisma);
    const viaCase = leadViaVisibleCaseWhere(user);
    // `{}` (unrestricted, Organization Admin) must not go inside OR: Prisma drops an empty element, so the
    // OR would match nothing and the admin could assign no lead at all.
    return viaCase && Object.keys(own).length > 0 ? { OR: [own, viaCase] } : own;
  };

  // ─── POST /api/v1/leads/bulk-assign/preview ─────────────────────
  router.post(
    '/bulk-assign/preview',
    authMiddleware,
    permissionMiddleware('lead:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { leadIds, departmentId } = req.body as { leadIds: string[]; departmentId: string };
        if (!Array.isArray(leadIds) || leadIds.length === 0) throw new ValidationError('leadIds array is required.');
        if (leadIds.length > 200) throw new ValidationError('Maximum 200 leads per bulk operation.');
        if (!departmentId) throw new ValidationError('departmentId is required.');
        const result = await leadService.previewAutoAssign(
          { tenantId, userId }, leadIds, departmentId, await assignableLeadWhere((req as AuthenticatedRequest).user),
        );
        res.json({ data: result });
      } catch (err) { next(err); }
    }
  );

  // ─── POST /api/v1/leads/bulk-assign ─────────────────────────────
  router.post(
    '/bulk-assign',
    authMiddleware,
    permissionMiddleware('lead:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { leadIds, mode, userId: targetUserId, departmentId } = req.body as {
          leadIds: string[];
          mode: 'MANUAL' | 'AUTO';
          userId?: string;
          departmentId?: string;
        };
        if (!Array.isArray(leadIds) || leadIds.length === 0) throw new ValidationError('leadIds array is required.');
        if (leadIds.length > 200) throw new ValidationError('Maximum 200 leads per bulk operation.');
        if (mode !== 'MANUAL' && mode !== 'AUTO') throw new ValidationError('mode must be MANUAL or AUTO.');
        await checkBulkOperationLimit(userId, tenantId);
        const result = await leadService.bulkAssign(
          { tenantId, userId }, { leadIds, mode, userId: targetUserId, departmentId },
          await assignableLeadWhere((req as AuthenticatedRequest).user),
        );
        res.json({ data: result });
      } catch (err) { next(err); }
    }
  );

  // ─── GET /api/v1/leads/bulk-assign/documentation-assignees ──────
  // Assignable pool for Documentation-department lead assignment: ALL active users of the caller's
  // tenant who sit in the Documentation department (no role filter). Read-only — assignment itself
  // goes through POST /bulk-assign (MANUAL/AUTO). Returns the resolved Documentation departmentId too,
  // so the frontend uses it for AUTO without re-implementing the dept-name heuristic.
  router.get(
    '/bulk-assign/documentation-assignees',
    authMiddleware,
    permissionMiddleware('lead:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        // departmentId still resolves the Documentation dept for AUTO distribution only.
        // ponytail: Department has no `type` column; same name heuristic as auth.router nameToType
        // (contains 'doc', not 'sales'/'process'). Ceiling: a mis-named dept is mis-resolved — add Department.type.
        const docDepts = await prisma.department.findMany({
          where: {
            tenantId,
            name: { contains: 'doc', mode: 'insensitive' },
            NOT: [
              { name: { contains: 'sales', mode: 'insensitive' } },
              { name: { contains: 'process', mode: 'insensitive' } },
            ],
          },
          select: { id: true },
        });
        // Single source of truth for AUTO: only an unambiguous single match yields a departmentId.
        const departmentId = docDepts.length === 1 ? docDepts[0].id : null;
        // MANUAL pool is MARKER-based, not department- or lead:view-based: active tenant users who
        // hold `lead:receive:documentation` via a NON-system (same-tenant, non-deleted) role. The
        // isSystem:false filter excludes Organization Admin (the only system role, which holds every
        // permission incl. the marker). Role/UserRole/Role aren't tenant-scoped by db.ts, so the
        // tenant + soft-delete filters on `role` are load-bearing.
        const users = await prisma.user.findMany({
          where: {
            tenantId,
            deletedAt: null,
            status: UserStatus.ACTIVE,
            userRoles: {
              some: {
                role: {
                  tenantId,
                  deletedAt: null,
                  isSystem: false,
                  permissions: { some: { permission: { slug: 'lead:receive:documentation' } } },
                },
              },
            },
          },
          select: { id: true, firstName: true, lastName: true, email: true },
          orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
        });
        const payload: DocumentationAssigneesResponse = { departmentId, users };
        res.json(payload);
      } catch (err) { next(err); }
    }
  );

  // ─── POST /api/v1/leads/bulk-delete ─────────────────────────────
  // Must be defined before /:id to avoid route conflict
  router.post(
    '/bulk-delete',
    authMiddleware,
    permissionMiddleware('lead:delete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { ids } = req.body as { ids: string[] };
        if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('ids array is required.');
        if (ids.length > 200) throw new ValidationError('Maximum 200 leads per bulk operation.');
        const result = await leadService.bulkSoftDelete({ tenantId, userId }, ids, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/bulk-restore ────────────────────────────
  // Must be defined before /:id to avoid route conflict
  router.post(
    '/bulk-restore',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { ids } = req.body as { ids: string[] };
        if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('ids array is required.');
        if (ids.length > 200) throw new ValidationError('Maximum 200 leads per bulk operation.');
        const result = await leadService.bulkRestore({ tenantId, userId }, ids, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/bulk-permanent-delete ───────────────────
  // Must be defined before /:id to avoid route conflict
  router.post(
    '/bulk-permanent-delete',
    authMiddleware,
    permissionMiddleware('lead:delete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { ids } = req.body as { ids: string[] };
        if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('ids array is required.');
        if (ids.length > 200) throw new ValidationError('Maximum 200 leads per bulk operation.');
        const result = await leadService.bulkPermanentDelete({ tenantId, userId }, ids, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/import ───────────────────────────────────
  // Must be defined before /:id to avoid route conflict
  router.post(
    '/import',
    authMiddleware,
    permissionMiddleware('lead:create'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await checkImportRateLimit(tenantId, req.ip ?? '');
        const { rows, onDuplicates = 'skip' } = req.body as {
          rows: Array<{
            firstName: string; lastName: string; email?: string; phone?: string;
            company?: string; source?: string; stage?: string; priority?: string;
            notes?: string; score?: number; expectedValue?: number | string;
            followUpDate?: string; expectedCloseDate?: string;
            country?: string; state?: string; city?: string;
            area?: string; postalCode?: string; freeformAddress?: string; ownerId?: string;
            customFieldValues?: Array<{ fieldId: string; value: string | null }>;
            tagNames?: string[];
          }>;
          onDuplicates?: 'skip' | 'overwrite';
        };

        if (!Array.isArray(rows) || rows.length === 0) throw new ValidationError('rows must be a non-empty array.');
        if (rows.length > 5000) throw new ValidationError('Maximum 5,000 rows per import.');
        if (onDuplicates !== 'skip' && onDuplicates !== 'overwrite') throw new ValidationError('onDuplicates must be "skip" or "overwrite".');

        // Per-row validation: skip invalid rows, import valid ones
        const SELECTABLE_STAGES_IMPORT = new Set<string>([LeadStage.NEW, LeadStage.QUALIFIED, LeadStage.INTERESTED, LeadStage.FOLLOW_UP, LeadStage.CALL_BACK_REQUESTED, LeadStage.CALL_NOT_RECEIVED, LeadStage.OTHER, LeadStage.DISQUALIFIED]);
        // Keys are post-normalization (spaces/hyphens → '_'), so the on-screen labels
        // ("Follow-Up", "Call Back Requested", "Call Not Received") all resolve.
        const STAGE_ALIASES: Record<string, string> = {
          CALLBACK: 'CALL_BACK_REQUESTED', CALL_BACK: 'CALL_BACK_REQUESTED',
          NOT_RECEIVED: 'CALL_NOT_RECEIVED',
        };
        const SOURCE_ALIASES: Record<string, LeadSource> = {
          LINKEDIN: LeadSource.SOCIAL_MEDIA, FACEBOOK: LeadSource.SOCIAL_MEDIA,
          TWITTER: LeadSource.SOCIAL_MEDIA, INSTAGRAM: LeadSource.SOCIAL_MEDIA,
          YOUTUBE: LeadSource.SOCIAL_MEDIA, SOCIAL: LeadSource.SOCIAL_MEDIA,
          WEB: LeadSource.WEBSITE, TRADESHOW: LeadSource.TRADE_SHOW, TRADE_SHOWS: LeadSource.TRADE_SHOW,
          EMAIL_CAMPAIGNS: LeadSource.EMAIL_CAMPAIGN, EMAILCAMPAIGN: LeadSource.EMAIL_CAMPAIGN,
        };
        const normalizeSource = (v: string | undefined): LeadSource => {
          if (!v) return LeadSource.OTHER;
          const up = v.trim().toUpperCase();
          if (SOURCE_ALIASES[up]) return SOURCE_ALIASES[up]!;
          if ((Object.values(LeadSource) as string[]).includes(up)) return up as LeadSource;
          return LeadSource.OTHER;
        };
        const normalizeStage = (v: string | undefined): string | undefined => {
          if (!v) return v;
          const up = v.trim().toUpperCase().replace(/[\s-]+/g, '_');
          return STAGE_ALIASES[up] ?? up;
        };
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const rowErrors: Array<{ row: number; message: string }> = [];
        const invalidRowIndices = new Set<number>();
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          // Normalize stage + source in-place before validation
          if (row.stage) row.stage = normalizeStage(row.stage);
          if (!row.firstName || !row.lastName) {
            rowErrors.push({ row: i + 1, message: 'firstName and lastName are required.' });
            invalidRowIndices.add(i);
            continue;
          }
          if (row.stage && !SELECTABLE_STAGES_IMPORT.has(row.stage)) {
            rowErrors.push({ row: i + 1, message: `Stage "${row.stage}" is not valid for import. Use one of: ${[...SELECTABLE_STAGES_IMPORT].join(', ')}.` });
            invalidRowIndices.add(i);
            continue;
          }
          // Follow-up-required stages must carry a parseable follow-up date —
          // same rule as create/update; import bypasses leadService so it
          // re-checks here (INTERESTED included via FOLLOW_UP_REQUIRED_STAGES).
          const stageEnum = row.stage as LeadStage | undefined;
          if (stageEnum && FOLLOW_UP_REQUIRED_STAGES.has(stageEnum)) {
            const d = row.followUpDate ? new Date(row.followUpDate) : null;
            if (!d || isNaN(d.getTime())) {
              rowErrors.push({
                row: i + 1,
                message: stageEnum === LeadStage.INTERESTED
                  ? 'Follow-up Date is required for Interested leads.'
                  : `followUpDate is required for stage ${row.stage}.`,
              });
              invalidRowIndices.add(i);
              continue;
            }
          }
          if (row.expectedCloseDate && isNaN(new Date(row.expectedCloseDate).getTime())) {
            rowErrors.push({ row: i + 1, message: 'Expected Close Date is not a valid date.' });
            invalidRowIndices.add(i);
            continue;
          }
          // Normalize + validate priority (import writes it directly via
          // createMany — an invalid enum would fail the whole chunk).
          if (row.priority !== undefined && row.priority !== null && String(row.priority).trim() !== '') {
            const up = String(row.priority).trim().toUpperCase();
            if (!(Object.values(LeadPriority) as string[]).includes(up)) {
              rowErrors.push({ row: i + 1, message: `Priority "${row.priority}" is not valid. Use one of: ${Object.values(LeadPriority).join(', ')}.` });
              invalidRowIndices.add(i);
              continue;
            }
            row.priority = up;
          } else {
            row.priority = undefined;
          }
          // Custom field values: shape/size checks here; tenant-scope check
          // happens batch-wide right after the loop.
          if (row.customFieldValues !== undefined && !Array.isArray(row.customFieldValues)) {
            rowErrors.push({ row: i + 1, message: 'customFieldValues must be an array.' });
            invalidRowIndices.add(i);
            continue;
          }
          if (Array.isArray(row.customFieldValues) && row.customFieldValues.length > 50) {
            rowErrors.push({ row: i + 1, message: 'Maximum 50 custom field values per lead.' });
            invalidRowIndices.add(i);
            continue;
          }
        }

        // Resolve custom-field definitions and owner ids ONCE, scoped to this
        // tenant — a file can never reference another tenant's fields or users.
        const stillValidIdx = (): number[] => {
          const out: number[] = [];
          for (let i = 0; i < rows.length; i++) if (!invalidRowIndices.has(i)) out.push(i);
          return out;
        };

        const cfIds = [...new Set(stillValidIdx().flatMap((i) => (rows[i]!.customFieldValues ?? []).map((v) => v?.fieldId).filter((v): v is string => typeof v === 'string')))];
        let cfDefs = new Map<string, { name: string; type: string; options: unknown }>();
        if (cfIds.length > 0) {
          const defs = await (prisma as any).leadFieldDef.findMany({
            where: { id: { in: cfIds }, tenantId },
            select: { id: true, name: true, type: true, options: true },
          });
          cfDefs = new Map(defs.map((d: { id: string; name: string; type: string; options: unknown }) => [d.id, d]));
        }
        for (const i of stillValidIdx()) {
          for (const v of rows[i]!.customFieldValues ?? []) {
            const def = v && typeof v.fieldId === 'string' && UUID_RE.test(v.fieldId) ? cfDefs.get(v.fieldId) : undefined;
            if (!def) {
              rowErrors.push({ row: i + 1, message: 'Unknown custom field — the referenced field does not exist in your organization.' });
              invalidRowIndices.add(i);
              break;
            }
            const checked = checkCustomValue(def, v.value);
            if ('error' in checked) {
              rowErrors.push({ row: i + 1, message: `${def.name}: ${checked.error}` });
              invalidRowIndices.add(i);
            } else {
              v.value = checked.value;
            }
          }
        }

        // Owner ids: only ids belonging to THIS tenant's active users are kept.
        // A foreign/unknown UUID fails the row loudly instead of silently
        // reassigning (or silently dropping) ownership. Non-UUID text (e.g. an
        // email column from an external file) maps to unassigned below.
        // A non-admin may only import leads it owns: any other non-empty owner fails the row.
        const isAdmin = await isOrganizationAdmin(prisma, userId);
        if (!isAdmin) {
          for (const i of stillValidIdx()) {
            const oid = rows[i]!.ownerId;
            if (oid && oid !== userId) {
              rowErrors.push({ row: i + 1, message: 'You can only import leads owned by yourself.' });
              invalidRowIndices.add(i);
            }
          }
        }
        const ownerCandidates = [...new Set(stillValidIdx()
          .map((i) => rows[i]!.ownerId)
          .filter((v): v is string => !!v && UUID_RE.test(v)))];
        let validOwnerIds = new Set<string>();
        if (ownerCandidates.length > 0) {
          const owners = await prisma.user.findMany({
            where: { id: { in: ownerCandidates }, tenantId, deletedAt: null },
            select: { id: true },
          });
          validOwnerIds = new Set(owners.map((u) => u.id));
        }
        for (const i of stillValidIdx()) {
          const oid = rows[i]!.ownerId;
          if (oid && UUID_RE.test(oid) && !validOwnerIds.has(oid)) {
            rowErrors.push({ row: i + 1, message: 'Owner ID does not match a user in your organization.' });
            invalidRowIndices.add(i);
          }
        }
        if (invalidRowIndices.size === rows.length) {
          return res.status(400).json({ error: { message: 'All rows failed validation.', code: 'IMPORT_VALIDATION_FAILED', errors: rowErrors } });
        }

        // Batch duplicate detection — one query for all emails + phones (valid rows only).
        // Emails compare case-insensitively; phones compare by normalized digits (so
        // "+91 98765 43210" matches "9876543210"), against the lead's own phone and
        // every ACTIVE number in its phone history.
        const emailKey = (v?: string | null) => (v ? v.trim().toLowerCase() : '');
        const phoneKey = (v?: string | null) => (v ? normalizePhone(v) ?? v.trim() : '');
        const validRows = rows.filter((_, i) => !invalidRowIndices.has(i));
        const emails = [...new Set(validRows.map(r => r.email?.trim()).filter(Boolean))] as string[];
        const rawPhones = validRows.map(r => r.phone?.trim()).filter(Boolean) as string[];
        const phoneKeys = [...new Set(rawPhones.map(p => phoneKey(p)))];
        const dupeWhere: Prisma.LeadWhereInput[] = [];
        if (emails.length) dupeWhere.push({ email: { in: emails, mode: 'insensitive' } });
        if (rawPhones.length) {
          dupeWhere.push({ phone: { in: [...new Set([...rawPhones, ...phoneKeys])] } });
          dupeWhere.push({ phones: { some: { tenantId, status: 'ACTIVE', phoneNormalized: { in: phoneKeys } } } });
        }

        const existing = dupeWhere.length
          ? await prisma.lead.findMany({
              where: { tenantId, deletedAt: null, OR: dupeWhere },
              select: {
                id: true, email: true, phone: true,
                phones: { where: { status: 'ACTIVE' }, select: { phoneNormalized: true } },
              },
            })
          : [];

        const existingByEmail = new Map<string, string>();
        const existingByPhone = new Map<string, string>();
        for (const e of existing) {
          if (e.email) existingByEmail.set(emailKey(e.email), e.id);
          if (e.phone) existingByPhone.set(phoneKey(e.phone), e.id);
          for (const p of e.phones) if (p.phoneNormalized) existingByPhone.set(p.phoneNormalized, e.id);
        }
        // Many leads (seeded, or created before phone history existed) have no LeadPhone rows,
        // so also compare Lead.phone itself, normalized in SQL exactly like normalizePhone():
        // digits only, a 12-digit number starting 91 loses the 91.
        if (phoneKeys.length) {
          const byStoredPhone = await prisma.$queryRaw<Array<{ id: string; k: string }>>`
            SELECT id, k FROM (
              SELECT id, CASE WHEN length(d) = 12 AND d LIKE '91%' THEN substr(d, 3) ELSE d END AS k
              FROM (SELECT id, regexp_replace(phone, '\\D', '', 'g') AS d FROM "Lead"
                    WHERE "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL AND phone IS NOT NULL) s
            ) n WHERE k = ANY(${phoneKeys}::text[])`;
          for (const r of byStoredPhone) if (!existingByPhone.has(r.k)) existingByPhone.set(r.k, r.id);
        }

        const toCreate: Array<{ i: number; row: typeof rows[0] }> = [];
        let toUpdate: Array<{ i: number; id: string; row: typeof rows[0] }> = [];
        // inFile: the same email/phone already appeared on an earlier row of this file.
        const duplicates: Array<{ row: number; email?: string; phone?: string; inFile?: boolean }> = [];
        const seenEmails = new Set<string>();
        const seenPhones = new Set<string>();

        for (let i = 0; i < rows.length; i++) {
          if (invalidRowIndices.has(i)) continue;
          const row = rows[i]!;
          const ek = emailKey(row.email);
          const pk = phoneKey(row.phone);
          const existingId = (ek && existingByEmail.get(ek)) || (pk && existingByPhone.get(pk)) || undefined;
          const inFile = !existingId && ((!!ek && seenEmails.has(ek)) || (!!pk && seenPhones.has(pk)));
          if (ek) seenEmails.add(ek);
          if (pk) seenPhones.add(pk);
          if (existingId || inFile) {
            duplicates.push({ row: i + 1, email: row.email, phone: row.phone, ...(inFile ? { inFile: true } : {}) });
            if (onDuplicates === 'overwrite' && existingId) toUpdate.push({ i, id: existingId, row });
          } else {
            toCreate.push({ i, row });
          }
        }

        // Create rows individually so nested writes (tags, custom fields)
        // are atomic per lead — Prisma wraps each create + its nested writes
        // in one transaction; a failure skips exactly that lead.
        // ponytail: per-row create instead of createMany — createMany cannot
        // do nested writes, and silently dropping customFieldValues was the
        // round-trip incident. Batch again only if Prisma supports it.
        let imported = 0;
        let raceSkipped = 0; // rows dropped by DB unique constraint (TOCTOU race)
        const errors: Array<{ row: number; message: string }> = [];

        // Resolve tag names → ids once per unique name (same upsert as leadService).
        const tagIdByName = new Map<string, string>();
        const resolveTagIdsForImport = async (names: string[] | undefined): Promise<string[]> => {
          if (!names?.length) return [];
          const out: string[] = [];
          for (const raw of names) {
            const name = String(raw ?? '').trim();
            if (!name) continue;
            let id = tagIdByName.get(name);
            if (!id) {
              const tag: { id: string } = await (prisma as any).leadTag.upsert({
                where: { tenantId_name: { tenantId, name } },
                create: { tenantId, name },
                update: { usageCount: { increment: 1 } },
                select: { id: true },
              });
              id = tag.id;
              tagIdByName.set(name, id);
            }
            if (!out.includes(id)) out.push(id);
          }
          return out;
        };

        // Ownerless import rows: a non-admin importer owns them (admin: stay unassigned for distribution).
        const defaultOwnerId = isAdmin ? null : userId;
        const buildLeadData = (row: typeof rows[0]) => {
          const rowStage = (row.stage as LeadStage | undefined) ?? LeadStage.NEW;
          return {
          tenantId,
          ownerId: row.ownerId && validOwnerIds.has(row.ownerId) ? row.ownerId : defaultOwnerId,
          firstName: row.firstName,
          lastName: row.lastName,
          // Normalize empty strings to null so the partial unique index treats them
          // as absent rather than as a (tenantId, '') unique constraint value.
          email: row.email || null,
          phone: row.phone || null,
          company: row.company || null,
          source: normalizeSource(row.source),
          status: LeadStatus.NEW,
          stage: rowStage,
          priority: (row.priority as LeadPriority | undefined) ?? LeadPriority.MEDIUM,
          // One entry point for notes — see routeImportNote: ≤500 becomes a leadNote row below,
          // only oversize (>500) is preserved verbatim in the legacy column for manual review.
          notes: routeImportNote(row.notes).legacyColumn,
          score: typeof row.score === 'number' ? row.score : 0,
          expectedValue: row.expectedValue !== undefined
            ? new Prisma.Decimal(Number(row.expectedValue))
            : new Prisma.Decimal(0),
          // Written by the single follow-up writer right after the create (same transaction).
          followUpDate: null,
          expectedCloseDate: row.expectedCloseDate ? new Date(row.expectedCloseDate) : null,
          country: row.country ?? null,
          state: row.state ?? null,
          city: row.city ?? null,
          area: row.area ?? null,
          postalCode: row.postalCode ?? null,
          freeformAddress: row.freeformAddress ?? null,
          // Already validated against THIS tenant's field defs above — values
          // round-trip exactly as imported (the old code wrote [] here).
          customFieldValues: (row.customFieldValues ?? []).map((v) => ({ fieldId: v.fieldId, value: v.value })),
        }; };

        for (const { i, row } of toCreate) {
          try {
            await prisma.$transaction(async (tx) => {
              const tagIds = await resolveTagIdsForImport(row.tagNames);
              const created = await tx.lead.create({
                data: {
                  ...buildLeadData(row),
                  ...(tagIds.length ? { tags: { create: tagIds.map((tagId) => ({ tagId })) } } : {}),
                } as any,
              });
              await setLeadFollowUp(tx, tenantId, created.id, {
                date: row.followUpDate || null,
                stage: (row.stage as LeadStage | undefined) ?? LeadStage.NEW,
              });
              if (row.phone) {
                await leadService.phoneService.attach(tx, created.id, tenantId, row.phone, { isPrimary: true, source: 'IMPORT' });
              }
              // Materialize person contact
              await tx.contact.create({
                data: {
                  tenantId, leadId: created.id,
                  firstName: row.firstName, lastName: row.lastName,
                  email: row.email || null, phone: row.phone || null,
                  company: row.company ?? null, isMain: true,
                },
              });
              // Route an imported note (≤500) into the leadNote table atomically with the lead.
              await createImportNote(tx, tenantId, created.id, userId, row.notes);
            });
            imported++;
          } catch (err: any) {
            if (err?.code === 'P2002') { // concurrent import raced the same unique key
              raceSkipped++;
              duplicates.push({ row: i + 1, email: row.email, phone: row.phone });
            } else {
              // Row numbers are the caller's own (index in `rows`), never a position in toCreate.
              logger.warn({ tenantId, row: i + 1, code: err?.code }, 'lead_import_row_failed');
              errors.push({ row: i + 1, message: 'This lead could not be saved. Check the row and try again.' });
            }
          }
        }

        // Overwrite only duplicates in the caller's own view. Duplicate detection above stays
        // tenant-wide (the unique email/phone keys are tenant-wide), so a row matching a lead the
        // caller cannot see is reported as a duplicate and skipped, never written.
        const ownerFilter = toUpdate.length > 0 ? await leadOwnerFilter((req as AuthenticatedRequest).user, prisma) : {};
        if (toUpdate.length > 0) {
          const visible = new Set((await prisma.lead.findMany({
            where: {
              id: { in: toUpdate.map((u) => u.id) }, tenantId, deletedAt: null,
              ...ownerFilter,
            },
            select: { id: true },
          })).map((l) => l.id));
          toUpdate = toUpdate.filter((u) => visible.has(u.id));
        }

        // Merge custom fields for overwrite targets in one fetch — imported
        // values win per fieldId; untouched fields on the existing lead stay.
        const mergedCfById = new Map<string, Array<{ fieldId: string; value: string | null }>>();
        if (toUpdate.length > 0) {
          const existingLeads = await prisma.lead.findMany({
            where: { id: { in: toUpdate.map((u) => u.id) }, tenantId },
            select: { id: true, customFieldValues: true },
          });
          for (const el of existingLeads) {
            const arr = Array.isArray(el.customFieldValues)
              ? (el.customFieldValues as Array<{ fieldId: string; value: string | null }>)
              : [];
            mergedCfById.set(el.id, arr.filter((v) => v && typeof v.fieldId === 'string'));
          }
          for (const { id, row } of toUpdate) {
            const merged = new Map((mergedCfById.get(id) ?? []).map((v) => [v.fieldId, v]));
            for (const v of row.customFieldValues ?? []) merged.set(v.fieldId, { fieldId: v.fieldId, value: v.value });
            mergedCfById.set(id, [...merged.values()]);
          }
        }

        // Overwrite duplicates individually
        for (const { i, id, row } of toUpdate) {
          try {
            await prisma.$transaction(async (tx) => {
              const tagIds = await resolveTagIdsForImport(row.tagNames);
              if (tagIds.length) {
                await (tx as any).leadTagAssignment.deleteMany({ where: { leadId: id } });
                await (tx as any).leadTagAssignment.createMany({
                  data: tagIds.map((tagId) => ({ leadId: id, tagId })),
                  skipDuplicates: true,
                });
              }
              const updateResult = await tx.lead.updateMany({
                where: { id, tenantId, deletedAt: null, ...ownerFilter }, // re-checked at write time: count 0 rolls back
                data: {
                  firstName: row.firstName,
                  lastName: row.lastName,
                  phone: row.phone || null,
                  company: row.company ?? null,
                  source: row.source as LeadSource | undefined,
                  stage: row.stage as LeadStage | undefined,
                  priority: row.priority as LeadPriority | undefined,
                  // Re-import never clobbers or duplicates notes — notes live in the leadNote table
                  // and are managed there, not overwritten by a bulk lead update.
                  score: typeof row.score === 'number' ? row.score : undefined,
                  expectedValue: row.expectedValue !== undefined
                    ? new Prisma.Decimal(Number(row.expectedValue))
                    : undefined,
                  expectedCloseDate: row.expectedCloseDate ? new Date(row.expectedCloseDate) : undefined,
                  country: row.country ?? null,
                  state: row.state ?? null,
                  city: row.city ?? null,
                  area: row.area ?? null,
                  postalCode: row.postalCode ?? null,
                  freeformAddress: row.freeformAddress ?? null,
                  customFieldValues: mergedCfById.get(id) ?? [],
                },
              });
              if (updateResult.count > 0) {
                // Follow-up date AFTER the stage write above (same tx): the single writer locks the row
                // and decides the stage invariant against the NEW stage. Overwrite semantics kept: a row
                // without a date clears it.
                await setLeadFollowUp(tx, tenantId, id, {
                  date: row.followUpDate || null,
                  stage: row.stage as LeadStage | undefined,
                });
                // R5: attach imported phone (reactivates INACTIVE rows)
                if (row.phone) {
                  await leadService.phoneService.attach(tx, id, tenantId, row.phone, { isPrimary: true, source: 'IMPORT' });
                }
                // B6: Sync isMain contact on overwrite
                const mainContact = await tx.contact.findFirst({
                  where: { leadId: id, tenantId, isMain: true, deletedAt: null },
                  select: { id: true },
                });
                if (mainContact) {
                  await tx.contact.update({
                    where: { id: mainContact.id },
                    data: {
                      firstName: row.firstName, lastName: row.lastName,
                      email: row.email || null, phone: row.phone || null,
                      company: row.company ?? null,
                    },
                  });
                }
              } else {
                throw new Error('Overwrite target no longer exists or is inaccessible');
              }
            });
            imported++;
          } catch (err: any) {
            if (err.message === 'Overwrite target no longer exists or is inaccessible') {
              errors.push({ row: i + 1, message: err.message });
            } else {
              logger.warn({ tenantId, row: i + 1, code: err?.code }, 'lead_import_overwrite_failed');
              errors.push({ row: i + 1, message: 'This lead could not be updated. Check the row and try again.' });
            }
          }
        }

        const allErrors = [...rowErrors, ...errors].sort((a, b) => a.row - b.row);
        // Skipped = rows left out because the lead already exists (or repeats an earlier row).
        // Invalid rows are NOT counted here — they are already reported in errors/failed.
        const skipped = onDuplicates === 'skip' ? duplicates.length : raceSkipped;
        // Structured summary — counts and row numbers only, never cell contents.
        logger.info(
          {
            tenantId,
            userId,
            rowsReceived: rows.length,
            imported,
            skipped,
            duplicates: duplicates.length,
            failed: allErrors.length,
          },
          'lead_import_summary'
        );
        res.json({
          data: {
            imported,
            skipped,
            duplicates,
            failed: allErrors.length,
            errors: allErrors,
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/stage-counts ──────────────────────────────
  router.get(
    '/stage-counts',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;
        const ownerId = req.query.ownerId as string | undefined;
        const roleId = req.query.roleId as string | undefined;
        const source = req.query.source as string | undefined;
        const priority = req.query.priority as string | undefined;
        const search = req.query.search as string | undefined;

        const ownerFilter = await buildOwnerFilter(
          (scope ?? 'OWN') as ScopeType,
          userId, teamId, departmentId, prisma, true
        );

        const where: Prisma.LeadWhereInput = {
          tenantId,
          deletedAt: { equals: null },
          ...ownerFilter,
        };

        if (source) where.source = source as any;
        if (priority) where.priority = priority as any;

        const conjuncts = [...dealConjuncts(req), ...await buildAssigneeConjuncts(ownerId, roleId, tenantId, prisma)];
        if (search) {
          conjuncts.push({
            OR: [
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { company: { contains: search, mode: 'insensitive' } },
            ],
          });
        }
        if (conjuncts.length > 0) where.AND = conjuncts;

        const grouped = await prisma.lead.groupBy({
          by: ['stage'],
          where,
          _count: { id: true },
        });

        const counts: Record<string, number> = {};
        for (const g of grouped) {
          if (g.stage) counts[g.stage] = g._count.id;
        }

        res.json({ data: counts });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/assignment-summary ────────────────────────
  // Assignment distribution for higher-authority users: leads per owner,
  // unassigned count, how many the requesting user assigned (managerId
  // tracks the last assigner — see Lead.managerId in schema.prisma), and
  // role-grouped assignee options (roleGroups) for the dashboard filter.
  // Same tenant/scope filters as GET /leads.
  router.get(
    '/assignment-summary',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;

        const ownerFilter = await buildOwnerFilter(
          (scope ?? 'OWN') as ScopeType,
          userId, teamId, departmentId, prisma, true
        );

        const where: Prisma.LeadWhereInput = {
          tenantId,
          deletedAt: { equals: null },
          ...ownerFilter,
        };

        const grouped = await prisma.lead.groupBy({
          by: ['ownerId'],
          where,
          _count: { id: true },
        });

        const unassigned = grouped.find(g => g.ownerId === null)?._count.id ?? 0;
        const ownerGroups = grouped.filter((g): g is typeof g & { ownerId: string } => g.ownerId !== null);

        const owners = ownerGroups.length > 0
          ? await prisma.user.findMany({
              where: { id: { in: ownerGroups.map(g => g.ownerId) }, tenantId },
              select: { id: true, firstName: true, lastName: true },
            })
          : [];
        const nameById = Object.fromEntries(owners.map(u => [u.id, u]));

        const perOwner = ownerGroups
          .map(g => ({
            userId: g.ownerId,
            firstName: nameById[g.ownerId]?.firstName ?? null,
            lastName: nameById[g.ownerId]?.lastName ?? null,
            count: g._count.id,
          }))
          .sort((a, b) => b.count - a.count);

        const assignedByMe = await prisma.lead.count({ where: { ...where, managerId: userId } });

        // Role-grouped assignee options for the dashboard filter: every active
        // tenant user under their role(s) with live lead counts (0 when they own
        // none). User/UserRole/Role bypass db.ts scoping — explicit tenant +
        // soft-delete filters are load-bearing here.
        const allUsers = await prisma.user.findMany({
          where: { tenantId, deletedAt: null },
          // email is the fallback label for name-less users in the assignee dropdown
          select: { id: true, firstName: true, lastName: true, email: true },
        });
        const userById = new Map(allUsers.map((u) => [u.id, u]));
        const userRoles = allUsers.length > 0
          ? await prisma.userRole.findMany({
              where: {
                userId: { in: allUsers.map((u) => u.id) },
                role: { tenantId, deletedAt: null },
              },
              select: { userId: true, role: { select: { id: true, name: true } } },
            })
          : [];
        const countByOwner = new Map(ownerGroups.map((g) => [g.ownerId, g._count.id]));

        type AssigneeUser = { userId: string; firstName: string | null; lastName: string | null; email: string | null; count: number };
        const roleGroupsMap = new Map<string, { roleId: string; roleName: string; users: AssigneeUser[] }>();
        for (const ur of userRoles) {
          let group = roleGroupsMap.get(ur.role.id);
          if (!group) {
            group = { roleId: ur.role.id, roleName: ur.role.name, users: [] };
            roleGroupsMap.set(ur.role.id, group);
          }
          const u = userById.get(ur.userId);
          group.users.push({
            userId: ur.userId,
            firstName: u?.firstName ?? null,
            lastName: u?.lastName ?? null,
            email: u?.email ?? null,
            count: countByOwner.get(ur.userId) ?? 0,
          });
        }
        const displayName = (u: AssigneeUser) => `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim();
        const roleGroups = [...roleGroupsMap.values()]
          .map((g) => ({
            ...g,
            users: g.users.sort((a, b) => b.count - a.count || displayName(a).localeCompare(displayName(b))),
          }))
          .sort((a, b) => a.roleName.localeCompare(b.roleName));

        res.json({ data: { total: unassigned + perOwner.reduce((s, o) => s + o.count, 0), unassigned, assignedByMe, perOwner, roleGroups } });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads ────────────────────────────────────────────
  router.get(
    '/',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;

        const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
        const pageSize = req.query.pageSize
          ? parseInt(req.query.pageSize as string, 10)
          : 50;

        if (page < 1 || isNaN(page)) {
          throw new ValidationError('page must be a positive integer.');
        }
        if (pageSize < 1 || pageSize > 200 || isNaN(pageSize)) {
          throw new ValidationError('pageSize must be between 1 and 200.');
        }

        const whereClause = await buildLeadFilterWhere(req);

        const skip = (page - 1) * pageSize;
        const [data, total] = await Promise.all([
          prisma.lead.findMany({
            where: whereClause,
            skip,
            take: pageSize,
            orderBy: { createdAt: 'desc' },
            include: {
              tags: { include: { tag: true } },
            },
          }),
          prisma.lead.count({ where: whereClause }),
        ]);

        // Enrichment: owner names + last-meaningful-activity. Both depend only on
        // the page's leads (not on each other), so run them concurrently to remove
        // a sequential DB round-trip from the hot list path. Both are already
        // batched (no N+1).
        const ownerIds = [...new Set(data.filter((l: any) => l.ownerId).map((l: any) => l.ownerId as string))];
        const leadIds = data.map((l: any) => l.id as string);
        const [owners, activityMaxes] = await Promise.all([
          ownerIds.length > 0
            ? prisma.user.findMany({ where: { id: { in: ownerIds }, tenantId }, select: OWNER_SELECT })
            : Promise.resolve([] as Array<{ id: string }>),
          leadIds.length > 0
            ? (prisma as any).leadActivity.groupBy({
                by: ['leadId'],
                where: { leadId: { in: leadIds }, deletedAt: { equals: null } },
                _max: { createdAt: true },
              })
            : Promise.resolve([] as any[]),
        ]);
        const ownerMap = Object.fromEntries(owners.map((u: any) => [u.id, u]));
        const activityMap: Record<string, string | null> = Object.fromEntries(
          activityMaxes.map((a: any) => [a.leadId, a._max.createdAt ? new Date(a._max.createdAt).toISOString() : null])
        );

        const now = new Date();
        const enriched = data.map((l: any) => ({
          ...withFollowUp(l, now),
          tags: (l.tags ?? []).map((a: any) => a.tag),
          owner: l.ownerId ? (ownerMap[l.ownerId] ?? null) : null,
          lastMeaningfulActivityAt: activityMap[l.id] ?? null,
        }));

        res.json({ data: enriched, total, page, pageSize });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/export ─────────────────────────────────────
  // Full-fidelity CSV source: every stored lead field plus owner/role info,
  // tags, and notes aggregated from LeadNote (real notes no longer live in
  // lead.notes). Same filters as GET /, or an explicit ?ids= list for
  // export-selected. Defined before /:id to avoid route conflict.
  router.get(
    '/export',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;
        const idsParam = req.query.ids as string | undefined;

        let where: Prisma.LeadWhereInput;
        if (idsParam !== undefined) {
          // Export-selected: explicit id list, still bounded by scope + tenant.
          const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
          if (ids.length === 0 || ids.length > 200) {
            throw new ValidationError('ids must contain between 1 and 200 comma-separated lead ids.');
          }
          const ownerFilter = await buildOwnerFilter(
            (scope ?? 'OWN') as ScopeType, userId, teamId, departmentId, prisma, true
          );
          where = { tenantId, deletedAt: { equals: null }, ...ownerFilter, id: { in: ids } };
        } else {
          where = await buildLeadFilterWhere(req);
        }

        const EXPORT_CAP = 10000;
        const leads = await prisma.lead.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take: EXPORT_CAP,
          include: {
            tags: { include: { tag: true } },
            // All associated numbers for the "Additional Numbers" export column.
            // Scoped by the SAME `where` (tenant/permission/ownership/soft-delete) as
            // the lead query — these are nested relations, never a separate query.
            // Narrow selects only, to stay memory-safe up to EXPORT_CAP rows.
            contacts: { where: { deletedAt: null }, select: { phone: true } },
            // LeadPhone has no deletedAt and no DELETED status (enum is ACTIVE|INACTIVE),
            // so every row is an associated, non-deleted number — include all statuses.
            phones: { select: { phoneOriginal: true } },
          },
        });

        // Owner names + role names. User/UserRole/Role bypass db.ts scoping —
        // explicit tenant/soft-delete filters are load-bearing here.
        const ownerIds = [...new Set(leads.map((l) => l.ownerId).filter((v): v is string => Boolean(v)))];
        const owners = ownerIds.length > 0
          ? await prisma.user.findMany({
              where: { id: { in: ownerIds }, tenantId },
              select: { id: true, firstName: true, lastName: true },
            })
          : [];
        const rolesByUser = new Map<string, string[]>();
        if (ownerIds.length > 0) {
          const userRoles = await prisma.userRole.findMany({
            where: { userId: { in: ownerIds }, role: { tenantId, deletedAt: null } },
            select: { userId: true, role: { select: { name: true } } },
          });
          for (const ur of userRoles) {
            const names = rolesByUser.get(ur.userId) ?? [];
            names.push(ur.role.name);
            rolesByUser.set(ur.userId, names);
          }
        }
        const ownerById = Object.fromEntries(owners.map((u) => [u.id, u]));

        // Notes aggregated from LeadNote, oldest → newest, newlines preserved.
        const leadIds = leads.map((l) => l.id);
        const notes = leadIds.length > 0
          ? await prisma.leadNote.findMany({
              where: { leadId: { in: leadIds }, deletedAt: { equals: null } },
              orderBy: [{ leadId: 'asc' }, { createdAt: 'asc' }],
              select: { leadId: true, content: true },
            })
          : [];
        const notesByLead = new Map<string, string[]>();
        for (const n of notes) {
          const list = notesByLead.get(n.leadId) ?? [];
          list.push(n.content);
          notesByLead.set(n.leadId, list);
        }

        const now = new Date();
        const data = leads.map((l) => ({
          ...withFollowUp(l, now),
          tags: ((l.tags as Array<{ tag: unknown }>) ?? []).map((a) => a.tag),
          owner: l.ownerId
            ? {
                id: l.ownerId,
                firstName: ownerById[l.ownerId]?.firstName ?? null,
                lastName: ownerById[l.ownerId]?.lastName ?? null,
                roleNames: rolesByUser.get(l.ownerId) ?? [],
              }
            : null,
          notesCount: notesByLead.get(l.id)?.length ?? 0,
          notesText: (notesByLead.get(l.id) ?? []).join('\n'),
          allPhones: buildAdditionalPhones(l),
        }));

        res.json({ data, total: data.length, truncated: leads.length >= EXPORT_CAP });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/:id ────────────────────────────────────────
  router.get(
    '/:id',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;
        // Caller-scope enforcement (same filter as list/export): lead:view alone must not expose
        // any tenant lead by id. getLeadById stays unscoped — mutation paths reuse it.
        // ?caseId= (case view): readable when that case is visible to the caller and is this lead's.
        const ownerFilter = await leadReadableViaCase((req as AuthenticatedRequest).user, prisma, req.params.id, req.query.caseId)
          ? {}
          : await buildOwnerFilter((scope ?? 'OWN') as ScopeType, userId, teamId, departmentId, prisma, true);
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, tenantId, ...ownerFilter } });
        if (!lead) throw new ResourceNotFoundError();
        res.json(withFollowUp(lead));
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── PUT /api/v1/leads/:id ────────────────────────────────────────
  router.put(
    '/:id',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userReq = req as AuthenticatedRequest;
        const { userId, tenantId, decision } = userReq.user;
        await assertLeadInScope(userReq.user, prisma, req.params.id);
        const {
          firstName,
          lastName,
          email,
          phone,
          company,
          source,
          ownerId,
          status,
          score,
          stage,
          followUpDate,
          expectedValue,
          priority,
          expectedCloseDate,
          country,
          state,
          city,
          area,
          postalCode,
          freeformAddress,
          customFieldValues,
          tagNames,
        } = req.body as {
          firstName?: string;
          lastName?: string;
          email?: string;
          phone?: string;
          company?: string;
          source?: LeadSource;
          // `notes` intentionally not accepted on update — notes live in the notes API (leadNote).
          ownerId?: string;
          status?: LeadStatus;
          score?: number;
          stage?: LeadStage;
          followUpDate?: string | null;
          expectedValue?: number | string;
          priority?: LeadPriority;
          expectedCloseDate?: string | null;
          country?: string;
          state?: string;
          city?: string;
          area?: string;
          postalCode?: string;
          freeformAddress?: string | null;
          customFieldValues?: Array<{ fieldId: string; value: string | null }>;
          tagNames?: string[];
        };

        if (Array.isArray(customFieldValues)) {
          if (customFieldValues.length > 50) throw new ValidationError('Maximum 50 custom field values per lead.');
          for (const v of customFieldValues) {
            if (typeof v.value === 'string' && v.value.length > 1000) throw new ValidationError('Custom field value must be 1,000 characters or fewer.');
          }
        }

        if (stage && !Object.values(LeadStage).includes(stage)) {
          throw new ValidationError(
            `stage must be one of: ${Object.values(LeadStage).join(', ')}`
          );
        }

        if (priority && !Object.values(LeadPriority).includes(priority)) {
          throw new ValidationError(
            `priority must be one of: ${Object.values(LeadPriority).join(', ')}`
          );
        }

        // Changing the owner is an assignment: it needs lead:assign (as /bulk-assign does) and an
        // active user of the caller's tenant. Same owner / omitted ownerId keep the old behaviour.
        if (ownerId !== undefined) {
          if (ownerId !== null && (typeof ownerId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId))) {
            throw new ValidationError('ownerId must be a valid user id.');
          }
          const current = await prisma.lead.findFirst({ where: { id: req.params.id, tenantId }, select: { ownerId: true } });
          if (ownerId !== current?.ownerId) {
            const grant = userReq.user.permissions['lead:assign'];
            if (!grant || (typeof grant === 'object' && !grant.allowed)) throw new AuthorizationError();
            if (ownerId !== null && !(await prisma.user.findFirst({
              where: { id: ownerId, tenantId, deletedAt: null, status: UserStatus.ACTIVE }, select: { id: true },
            }))) throw new ValidationError('Invalid owner.');
          }
        }

        const lead = await leadService.updateLead(
          { tenantId, userId },
          decision,
          req.params.id,
          {
            firstName,
            lastName,
            email,
            phone,
            company,
            source,
            ownerId,
            status,
            score,
            stage,
            followUpDate,
            expectedValue,
            priority,
            expectedCloseDate,
            country,
            state,
            city,
            area,
            postalCode,
            freeformAddress,
            customFieldValues: Array.isArray(customFieldValues) ? customFieldValues : undefined,
            tagNames: Array.isArray(tagNames) ? tagNames : undefined,
          },
          await leadOwnerFilter(userReq.user, prisma)
        );

        const owner = lead.ownerId
          ? (await prisma.user.findFirst({
              where: { id: lead.ownerId, tenantId },
              select: OWNER_SELECT,
            }) ?? null)
          : null;
        res.json({ data: { ...withFollowUp(lead), owner } });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/:id/convert ──────────────────────────────
  router.post(
    '/:id/convert',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.id);
        const { contact, opportunity } = req.body as {
          contact: {
            firstName: string;
            lastName: string;
            email?: string;
            phone?: string;
            title?: string;
            company?: string;
          };
          opportunity: {
            title: string;
            value: number;
            currency?: OpportunityCurrency;
            expectedCloseDate?: string;
          };
        };

        if (!contact || !opportunity) {
          throw new ValidationError('contact and opportunity details are required.');
        }
        if (!contact.firstName || !contact.lastName) {
          throw new ValidationError('contact.firstName and contact.lastName are required.');
        }
        if (!opportunity.title || opportunity.value === undefined) {
          throw new ValidationError('opportunity.title and opportunity.value are required.');
        }

        const result = await leadService.convertLead(
          { tenantId, userId },
          req.params.id,
          {
            contact,
            opportunity: {
              ...opportunity,
              expectedCloseDate: opportunity.expectedCloseDate
                ? new Date(opportunity.expectedCloseDate)
                : undefined,
            },
          },
          await leadOwnerFilter((req as AuthenticatedRequest).user, prisma)
        );

        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/:id/waiting-higher-authority ──────────────
  // Manual toggle for the read-only "work completed, waiting for higher authority"
  // flag shown on the Leads list row. Idempotent; gated by lead:edit.
  router.post(
    '/:id/waiting-higher-authority',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.id);
        const { value } = req.body as { value?: unknown };
        if (typeof value !== 'boolean') throw new ValidationError('value (boolean) is required.');
        const lead = await leadService.setWaitingHigherAuthority({ tenantId, userId }, req.params.id, value, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.json({ data: withFollowUp(lead) });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── DELETE /api/v1/leads/:id ─────────────────────────────────────
  router.delete(
    '/:id',
    authMiddleware,
    permissionMiddleware('lead:delete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.id);
        await leadService.deleteLead({ tenantId, userId }, req.params.id, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/leads/:id/restore ─────────────────────────────
  router.post(
    '/:id/restore',
    authMiddleware,
    permissionMiddleware('lead:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.id, { deleted: true });
        await leadService.restoreLead({ tenantId, userId }, req.params.id, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.json({ message: 'Lead restored.' });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── DELETE /api/v1/leads/:id/permanent ─────────────────────────
  router.delete(
    '/:id/permanent',
    authMiddleware,
    permissionMiddleware('lead:delete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, req.params.id, { deleted: true });
        await leadService.permanentDeleteLead({ tenantId, userId }, req.params.id, await leadOwnerFilter((req as AuthenticatedRequest).user, prisma));
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/leads/:id/phones ──────────────────────────────────
  router.get(
    '/:id/phones',
    authMiddleware,
    permissionMiddleware('lead:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId, teamId, departmentId, scope } = (req as AuthenticatedRequest).user;
        const ownerFilter = await buildOwnerFilter(
          (scope ?? 'OWN') as ScopeType, userId, teamId, departmentId, prisma, true
        );
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, tenantId, deletedAt: null, ...ownerFilter } });
        if (!lead) { res.status(404).json({ error: { message: 'Lead not found.' } }); return; }
        const phones = await leadService.phoneService.listByLead(req.params.id, tenantId);
        res.json({ data: phones });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
