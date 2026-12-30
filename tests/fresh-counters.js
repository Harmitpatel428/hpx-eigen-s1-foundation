'use strict';
/** Limits on tries count in the database. Every test file starts from nothing, or one file's tries would use up another's. */
beforeAll(async () => {
  const client = new (require('@prisma/client').PrismaClient)();
  try { await client.$executeRawUnsafe('DELETE FROM "TryCounter"'); } finally { await client.$disconnect(); }
});
