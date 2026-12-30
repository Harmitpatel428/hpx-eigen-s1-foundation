import { PrismaClient } from '@prisma/client';

/** The only triggers migrations make (20261229000000, 20270101000000): they refuse to change, delete or empty a history. */
const GUARDS = [['deadline_history', 'ComponentDeadlineEvent'], ['component_status_history', 'ComponentStatusEvent']]
  .flatMap(([prefix, table]) => ['no_change', 'no_truncate'].map((end) => ({ name: `${prefix}_${end}`, found: `trigger ${prefix}_${end} on "${table}"` })));

/**
 * Every other trigger that is on, every rule, and every guard that is missing or off, in words. A healthy
 * database answers []; a trigger made by hand can break a write the code knows nothing about (lead delete, 42601).
 * A switched-off trigger runs nothing, so it is not reported as stray.
 */
export async function strayDatabaseRules(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ found: string }[]>`
    SELECT format('trigger %I on %s', tgname, tgrelid::regclass) AS found
    FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D'
    UNION ALL
    SELECT format('rule %I on %I.%I', rulename, schemaname, tablename)
    FROM pg_rules WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  `;
  const on = rows.map((r) => r.found);
  return [
    ...on.filter((found) => !GUARDS.some((g) => g.found === found)),
    ...GUARDS.filter((g) => !on.includes(g.found)).map((g) => `missing trigger ${g.name}`),
  ];
}
