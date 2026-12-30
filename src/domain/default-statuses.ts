import * as crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import type { Stage } from './status-rules';

/** The list every firm starts with. `to` is the number of the status it moves on to by itself. */
export const DEFAULT_STATUSES: readonly { stage: Stage; name: string; to?: number; cycle?: true }[] = [
  { stage: 'APPLICATION', name: 'Registration in Process' },
  { stage: 'APPLICATION', name: 'Common incentive in process' },
  { stage: 'APPLICATION', name: 'Application in process' },
  { stage: 'APPLICATION', name: 'PEC Application in process' },
  { stage: 'APPLICATION', name: 'FEC Application in process' },
  { stage: 'APPLICATION', name: 'DIC/IC IN PROCESS' },
  { stage: 'APPLICATION', name: 'Query Raised By Department' },
  { stage: 'APPLICATION', name: 'Query Documentation Process' },
  { stage: 'APPLICATION', name: 'Query Replied Submitted', to: 6 },
  { stage: 'APPLICATION', name: 'Departmental Visit Allocation' },
  { stage: 'APPLICATION', name: 'Visit Completed' },
  { stage: 'APPLICATION', name: 'PEC Certificate Approved' },
  { stage: 'APPLICATION', name: 'FEC Certificate Approved' },
  { stage: 'CLAIM', name: 'Claim Documents in Process' },
  { stage: 'CLAIM', name: 'Claim Submitted' },
  { stage: 'CLAIM', name: 'DIC/IC IN PROCESS' },
  { stage: 'CLAIM', name: 'Claim Query Raised By Department' },
  { stage: 'CLAIM', name: 'Claim Query Documentation Process' },
  { stage: 'CLAIM', name: 'Claim Query Replied Submitted', to: 16 },
  { stage: 'CLAIM', name: 'Subsidy Claim Approved', to: 14, cycle: true },
];

/** Gives a firm without any list the default one. A firm that has a list, also an edited or archived one, is left alone. True when it was made. */
export async function ensureDefaultStatusList(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`; // two seeds at once make one list
  if (await tx.componentStatusList.count({ where: { tenantId } })) return false;
  const list = await tx.componentStatusList.create({ data: { tenantId, name: 'Standard list', isDefault: true } });
  const ids = DEFAULT_STATUSES.map(() => crypto.randomUUID());
  await tx.componentStatus.createMany({
    data: DEFAULT_STATUSES.map((s, i) => ({
      id: ids[i], tenantId, listId: list.id, stage: s.stage, name: s.name, displayOrder: i + 1,
      autoNextId: s.to ? ids[s.to - 1] : null, startsNextCycle: !!s.cycle,
    })),
  });
  return true;
}
