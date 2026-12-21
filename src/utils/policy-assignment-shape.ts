import { Prisma, PrismaClient } from '@prisma/client';
import { componentAssigneeWhere } from './process-eligibility.helper';

/**
 * Case-detail shaping shared by Documentation (getCaseById) and Process (getCaseForProcess):
 * requirement component provenance + policy assignments with their component selections.
 */

export type ComponentAssignee = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  emailHandle: string;
  /** User is in E-component (can currently be assigned / work components). */
  eligible: boolean;
};

/** Active provenance only: which components require a requirement. */
export const COMPONENT_SOURCES_INCLUDE = {
  where:   { deletedAt: null },
  orderBy: [{ displayOrderAtLink: 'asc' }, { createdAt: 'asc' }],
  include: {
    component:         { select: { id: true, name: true } },
    componentDocument: { select: { id: true, name: true, isActive: true, deletedAt: true } },
  },
} satisfies Prisma.DocCaseDocument$componentSourcesArgs;

export const POLICY_ASSIGNMENTS_INCLUDE = {
  where:   { deletedAt: null },
  orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
  include: {
    caseType:   { select: { id: true, name: true, key: true, status: true, deletedAt: true } },
    components: {
      where:   { deletedAt: null },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
      include: { component: { select: { id: true, name: true, description: true, isMandatory: true, displayOrder: true, isActive: true, deletedAt: true } } },
    },
  },
} satisfies Prisma.DocCase$policyAssignmentsArgs;

type SourceRow = Prisma.DocCaseDocumentComponentSourceGetPayload<{ include: typeof COMPONENT_SOURCES_INCLUDE.include }>;
type AssignmentRow = Prisma.DocCasePolicyAssignmentGetPayload<{ include: typeof POLICY_ASSIGNMENTS_INCLUDE.include }>;

/** Flatten each document's component provenance. Every other document field rides along untouched. */
export function shapeDocuments<D extends { componentSources: SourceRow[] }>(docs: D[]) {
  return docs.map(d => {
    const { componentSources, ...doc } = d;
    return {
      ...doc,
      componentSources: componentSources.map(s => ({
        id:                   s.id,
        componentId:          s.componentId,
        componentName:        s.component.name,
        componentDocumentId:  s.componentDocumentId,
        componentDocumentName: s.componentDocument?.name ?? null,
        policyAssignmentId:   s.policyAssignmentId,
        policyComponentId:    s.policyComponentId,
        isMandatoryAtLink:    s.isMandatoryAtLink,
        displayOrderAtLink:   s.displayOrderAtLink,
        componentDocument:    s.componentDocument ? { isActive: s.componentDocument.isActive, deletedAt: s.componentDocument.deletedAt } : null,
      })),
    };
  });
}

/** Flag the effective primary (first by displayOrder) and reshape component selections. */
export function shapePolicyAssignments(rows: AssignmentRow[], assigneesById: Map<string, ComponentAssignee>) {
  return rows.map((pa, i) => ({
    id:           pa.id,
    caseTypeId:   pa.caseTypeId,
    proposalDate: pa.proposalDate,
    actualDate:   pa.actualDate,
    displayOrder: pa.displayOrder,
    isPrimary:    i === 0,
    derived:      false,
    caseType:     pa.caseType,
    components:   pa.components.map(c => ({
      selectionId:   c.id,
      componentId:   c.componentId,
      displayOrder:  c.displayOrder,
      component:     c.component,
      assignee:      (c.assignedTo && assigneesById.get(c.assignedTo)) || null,
      processStatus: c.processStatus,
    })),
  }));
}

/** Tenant-scoped assignee lookup; `eligible` = id ∈ E-component. */
export async function loadComponentAssignees(
  prisma: PrismaClient | Prisma.TransactionClient, tenantId: string, ids: string[],
): Promise<Map<string, ComponentAssignee>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const [users, eligible] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: unique }, tenantId }, select: { id: true, firstName: true, lastName: true, email: true } }),
    prisma.user.findMany({ where: { id: { in: unique }, ...componentAssigneeWhere(tenantId) }, select: { id: true } }),
  ]);
  const ok = new Set(eligible.map(u => u.id));
  return new Map(users.map(u => [u.id, {
    id: u.id, firstName: u.firstName, lastName: u.lastName,
    emailHandle: u.email.split('@')[0], eligible: ok.has(u.id),
  }]));
}

/**
 * Shaped assignments for a case detail. If no active assignment rows exist but a legacy
 * caseTypeId is set, emit a read-only derived entry so the edit dialog can prefill — this
 * sentinel (id `legacy:…`) is never persisted and the FE must send the plain caseTypeId on
 * first real save.
 */
export async function loadShapedPolicyAssignments(
  prisma: PrismaClient, tenantId: string, rows: AssignmentRow[], legacyCaseTypeId: string | null,
) {
  const ids = rows.flatMap(pa => pa.components.map(c => c.assignedTo)).filter((x): x is string => !!x);
  const shaped = shapePolicyAssignments(rows, await loadComponentAssignees(prisma, tenantId, ids));
  if (shaped.length > 0 || !legacyCaseTypeId) return shaped;
  const ct = await prisma.caseType.findFirst({
    where:  { id: legacyCaseTypeId, tenantId },
    select: { id: true, name: true, key: true, status: true, deletedAt: true },
  });
  return ct ? [{
    id: `legacy:${ct.id}`, caseTypeId: ct.id, proposalDate: null, actualDate: null,
    displayOrder: 0, isPrimary: true, derived: true, caseType: ct, components: [],
  }] : shaped;
}

/** "First Last", else the email handle. */
export function assigneeDisplayName(a: ComponentAssignee): string {
  return [a.firstName, a.lastName].filter(Boolean).join(' ').trim() || a.emailHandle;
}
