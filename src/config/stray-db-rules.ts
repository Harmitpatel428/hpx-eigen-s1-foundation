import { PrismaClient } from '@prisma/client';

/**
 * Every trigger that is on, and every rule, in words. No migration creates any, so a healthy database
 * answers []; one made by hand can break a write the code knows nothing about (lead delete, 42601).
 * A switched-off trigger runs nothing, so it is not reported.
 */
export async function strayDatabaseRules(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ found: string }[]>`
    SELECT format('trigger %I on %s', tgname, tgrelid::regclass) AS found
    FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D'
    UNION ALL
    SELECT format('rule %I on %I.%I', rulename, schemaname, tablename)
    FROM pg_rules WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  `;
  return rows.map((r) => r.found);
}
