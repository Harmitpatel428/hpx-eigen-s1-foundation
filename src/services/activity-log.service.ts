/** The activity log in Settings: who did what, with names in place of ids. The rows themselves are written by AuditService and never change. */
import { Prisma, PrismaClient } from '@prisma/client';
import { parseUuid } from '../domain/billing';
import { ValidationError } from '../types/exceptions';
import { cutPiece, NEWEST_FIRST, parsePiece, pieceOf } from '../utils/piece.helper';
import { nameOf, PERSON, Person } from './client-line.service';

/** What the "About" filter offers, and the kinds of record behind each choice. A test fails when a new kind is missing here. */
export const KINDS: Record<string, string[]> = {
  people: ['Session', 'User', 'UserInvitation', 'UserRole', 'Role', 'Permission', 'Department', 'Team'],
  clients: ['Lead', 'Opportunity', 'Activity'],
  files: ['DocCase', 'Document', 'DocCaseDocument', 'DocCasePolicyComponent', 'CaseStage', 'CaseTimeline', 'CaseFieldValue', 'MandateRequest', 'PortalContactChangeRequest'],
  money: ['INVOICE', 'PAYMENT'],
  firm: [
    'Tenant', 'TenantSettings', 'WorkingCalendar', 'DocPreset', 'CaseType', 'CaseTypeFieldPlacement', 'CaseTypeComponent', 'CaseTypeComponentDocument',
    'CaseStageTemplate', 'CaseFieldDefinition', 'CaseFieldOption', 'CaseFieldRule',
  ],
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Everyone who works or worked in the firm. */
export async function peopleOf(db: PrismaClient, tenantId: string): Promise<Map<string, string>> {
  const users = await db.user.findMany({ where: { tenantId }, select: { id: true, firstName: true, lastName: true, email: true } });
  return new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email]));
}

type Names = (ids: string[]) => Promise<[string, string | null][]>;

/** How to find the subject of each kind of record. Every search stays inside the firm; a client in the Recycle Bin still has a name. */
function subjects(db: PrismaClient, tenantId: string, people: Map<string, string>): Record<string, Names> {
  const own = (ids: string[]) => ({ id: { in: ids }, tenantId }), alsoDeleted = { deletedAt: {} };
  const lead = { lead: { select: PERSON } } as const, ofCase = { id: true, case: { select: lead } } as const;
  const clientOf = (rows: { id: string; case: { lead: Person } }[]) => rows.map((r): [string, string] => [r.id, nameOf(r.case.lead)]);
  const files: Names = async (ids) => (await db.docCase.findMany({ where: own(ids), select: { id: true, ...lead } })).map((r) => [r.id, nameOf(r.lead)]);
  return {
    Lead: async (ids) => (await db.lead.findMany({ where: { ...own(ids), ...alsoDeleted }, select: PERSON })).map((r) => [r.id, nameOf(r)]),
    Opportunity: async (ids) => (await db.opportunity.findMany({ where: { ...own(ids), ...alsoDeleted }, select: { id: true, ...lead } })).map((r) => [r.id, nameOf(r.lead)]),
    DocCase: files,
    CaseFieldValue: files, // written with the file's id
    // Opening the proof of a filing is logged like opening a document, with the filing's id.
    Document: async (ids) => {
      const [files, proofs] = await Promise.all([
        db.document.findMany({ where: own(ids), select: ofCase }),
        db.componentFiling.findMany({ where: own(ids), select: { id: true, selection: { select: { policyAssignment: { select: ofCase } } } } }),
      ]);
      return [...clientOf(files), ...proofs.map((r): [string, string] => [r.id, nameOf(r.selection.policyAssignment.case.lead)])];
    },
    DocCaseDocument: async (ids) => clientOf(await db.docCaseDocument.findMany({ where: own(ids), select: ofCase })),
    MandateRequest: async (ids) => clientOf(await db.mandateRequest.findMany({ where: own(ids), select: ofCase })),
    PortalContactChangeRequest: async (ids) => clientOf(await db.portalContactChangeRequest.findMany({ where: own(ids), select: ofCase })),
    CaseTimeline: async (ids) => clientOf(await db.caseTimeline.findMany({ where: own(ids), select: ofCase })),
    CaseStage: async (ids) => (await db.caseStage.findMany({ where: own(ids), select: { id: true, timeline: { select: ofCase } } })).map((r) => [r.id, nameOf(r.timeline.case.lead)]),
    DocCasePolicyComponent: async (ids) => (await db.docCasePolicyComponent.findMany({ where: own(ids), select: { id: true, policyAssignment: { select: ofCase } } })).map((r) => [r.id, nameOf(r.policyAssignment.case.lead)]),
    INVOICE: async (ids) => (await db.invoice.findMany({ where: { ...own(ids), ...alsoDeleted }, select: { id: true, invoiceNumber: true } })).map((r) => [r.id, r.invoiceNumber]),
    PAYMENT: async (ids) => (await db.payment.findMany({ where: { ...own(ids), ...alsoDeleted }, select: { id: true, invoice: { select: { invoiceNumber: true } } } })).map((r) => [r.id, r.invoice.invoiceNumber]),
    UserInvitation: async (ids) => (await db.userInvitation.findMany({ where: own(ids), select: { id: true, email: true, acceptedBy: true } })).map((r) => [r.id, people.get(r.acceptedBy ?? '') ?? r.email]),
    Role: async (ids) => (await db.role.findMany({ where: own(ids), select: { id: true, name: true } })).map((r) => [r.id, r.name]),
    CaseType: async (ids) => (await db.caseType.findMany({ where: own(ids), select: { id: true, name: true } })).map((r) => [r.id, r.name]),
    CaseFieldDefinition: async (ids) => (await db.caseFieldDefinition.findMany({ where: own(ids), select: { id: true, name: true } })).map((r) => [r.id, r.name]),
    DocPreset: async (ids) => (await db.docPreset.findMany({ where: own(ids), select: { id: true, name: true } })).map((r) => [r.id, r.name]),
  };
}

const COLUMNS = { id: true, eventType: true, entityType: true, entityId: true, actorUserId: true, createdAt: true, payload: true } satisfies Prisma.AuditLogSelect;
type Row = Prisma.AuditLogGetPayload<{ select: typeof COLUMNS }>;

/** Where the row itself says it. `undefined`: look the record up. */
function saidInTheRow({ eventType, entityType, entityId, actorUserId, payload }: Row, people: Map<string, string>): string | null | undefined {
  const said = (payload ?? {}) as Record<string, unknown>, text = (key: string) => (typeof said[key] === 'string' && said[key] ? String(said[key]) : null);
  const many = /^bulk:(\d+)$/.exec(entityId)?.[1];
  if (many) return `${many} client${many === '1' ? '' : 's'}`;
  if (['FIRM_RENAMED', 'FIRM_RENAME_HELD', 'APPROVED_THE_FIRM_NAME', 'REFUSED_THE_FIRM_NAME'].includes(eventType)) return text('to');
  if (eventType === 'FIRM_EXPORTED') return text('list');
  if (eventType === 'LEAD_PERMANENTLY_DELETED') return [text('firstName'), text('lastName')].filter(Boolean).join(' ') || null;
  if (eventType === 'PROCESS_CASE_COMPLETED' && text('caseNumber')) return text('caseNumber');
  if (eventType === 'INVITATION_ACCEPTED') return null; // the one who joined is the one who did it
  if (entityType === 'User') return entityId === actorUserId ? null : people.get(entityId) ?? null;
  if (entityType === 'UserRole') return people.get(entityId.slice(0, 36)) ?? null; // "<person>:<role>", "<person>_<role>" in old rows
  return undefined;
}

/** ?limit= &after= (see piece.helper) &actorUserId= &kind= : newest first. */
export async function activityLog(db: PrismaClient, tenantId: string, { limit = '50', after, actorUserId, kind }: Record<string, unknown>) {
  const piece = parsePiece({ limit, after })!, { take, where } = pieceOf(piece);
  if (kind !== undefined && !(typeof kind === 'string' && Object.keys(KINDS).includes(kind))) throw new ValidationError(`kind must be one of: ${Object.keys(KINDS).join(', ')}.`);
  const [people, rows] = await Promise.all([
    peopleOf(db, tenantId),
    db.auditLog.findMany({
      where: {
        AND: [where], tenantId, eventType: { not: 'TOKEN_REFRESHED' }, // the browser does that by itself
        ...(actorUserId !== undefined && { actorUserId: parseUuid(actorUserId, 'actorUserId') }), ...(kind !== undefined && { entityType: { in: KINDS[kind as string] } }),
      },
      orderBy: NEWEST_FIRST, take, select: COLUMNS,
    }),
  ]);

  const find = subjects(db, tenantId, people), wanted = new Map<string, Set<string>>();
  for (const row of rows) {
    if (saidInTheRow(row, people) === undefined && UUID.test(row.entityId) && find[row.entityType]) wanted.set(row.entityType, (wanted.get(row.entityType) ?? new Set()).add(row.entityId));
  }
  const names = new Map(await Promise.all([...wanted].map(async ([type, ids]) => [type, new Map(await find[type]!([...ids]))] as const)));

  return {
    ...cutPiece(rows, piece, (row) => {
      const said = saidInTheRow(row, people);
      return {
        id: row.id, eventType: row.eventType, createdAt: row.createdAt,
        who: row.actorUserId && (people.get(row.actorUserId) ?? 'A deleted account'),
        about: said === undefined ? names.get(row.entityType)?.get(row.entityId) ?? null : said,
      };
    }),
    people: [...people].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
