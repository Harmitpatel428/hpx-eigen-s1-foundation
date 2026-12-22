/**
 * Bulk component assignment rules.
 *
 * Pure functions only: no Prisma, no I/O. The service passes rows it already holds locked.
 */
import type { DocCaseStatus, ProcessHandoffState } from '@prisma/client';

export type BulkAssignReason = 'NOT_ON_CASE' | 'OUT_OF_WINDOW' | 'CASE_FROZEN';
export type BulkAssignRejection = { selectionId: string; reason: BulkAssignReason };

/** Why this case's components can't be assigned right now; null inside the Window. */
export function caseAssignBlock(
  status: DocCaseStatus, state: ProcessHandoffState,
): Exclude<BulkAssignReason, 'NOT_ON_CASE'> | null {
  if (state === 'COMPLETED') return 'CASE_FROZEN';
  return status === 'TRANSFERRED_TO_PROCESS' && state === 'ACCEPTED' ? null : 'OUT_OF_WINDOW';
}

/**
 * Split a request into what changes and what is already done. All-or-nothing: any rejection
 * empties the write set. `rows` are the requested selections that exist on the case; unknown,
 * deleted, other-case and other-tenant ids are all just NOT_ON_CASE.
 */
export function planBulkAssign<R extends { id: string; assignedTo: string | null }>(
  requestedIds: string[], rows: R[], block: ReturnType<typeof caseAssignBlock>, targetUserId: string,
): { rejected: BulkAssignRejection[]; changed: R[]; unchanged: R[] } {
  const byId = new Map(rows.map(r => [r.id, r]));
  const ids = [...new Set(requestedIds)];
  const rejected = ids.flatMap((selectionId): BulkAssignRejection[] => {
    const reason = byId.has(selectionId) ? block : 'NOT_ON_CASE';
    return reason ? [{ selectionId, reason }] : [];
  });
  if (rejected.length) return { rejected, changed: [], unchanged: [] };
  const found = ids.map(id => byId.get(id)!);
  return {
    rejected,
    changed: found.filter(r => r.assignedTo !== targetUserId),
    unchanged: found.filter(r => r.assignedTo === targetUserId),
  };
}
