/**
 * Component process status transitions.
 *
 * Pure lookup table: any (action, from) pair not listed is illegal and yields null.
 * Pure functions only: no Prisma, no I/O.
 */
import type { ComponentProcessStatus } from '@prisma/client';

export type ComponentAction = 'start' | 'complete' | 'reopen';

const TRANSITIONS: Record<ComponentAction, Partial<Record<ComponentProcessStatus, ComponentProcessStatus>>> = {
  start: { NOT_STARTED: 'IN_PROGRESS' },
  complete: { IN_PROGRESS: 'COMPLETED' },
  reopen: { COMPLETED: 'IN_PROGRESS' },
};

export function nextComponentStatus(
  action: ComponentAction,
  from: ComponentProcessStatus,
): ComponentProcessStatus | null {
  return TRANSITIONS[action][from] ?? null;
}
