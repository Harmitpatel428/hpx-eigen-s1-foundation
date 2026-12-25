/**
 * Audit chain integrity — integration tests.
 *
 * Exercises AuditService directly against real PostgreSQL: genesis creation,
 * sequential/concurrent chaining, cross-tenant isolation, and detection of
 * tampering, branching, duplicate hashes, and disconnected rows.
 */
import 'dotenv/config';
import { describe, it, afterAll, expect } from '@jest/globals';
import { Prisma, PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import { AuditService } from '../../src/services/audit.service';

const prisma = new PrismaClient();

function tenantId() { return crypto.randomUUID(); }

async function seedTenant(id: string) {
  await prisma.tenant.create({ data: { id, name: `test-${id.slice(0, 8)}` } });
}

async function cleanupTenant(id: string) {
  await prisma.auditLog.deleteMany({ where: { tenantId: id } });
  await prisma.tenant.deleteMany({ where: { id } });
}

const tenants: string[] = [];

afterAll(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await prisma.$disconnect();
});

describe('audit chain integrity', () => {
  it('1. creates genesis record for empty tenant', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({
      tenantId: tid, eventType: 'TEST', entityType: 'Test',
      entityId: '1', operation: 'CREATE', payload: { test: true },
    });

    const records = await prisma.auditLog.findMany({ where: { tenantId: tid } });
    expect(records).toHaveLength(1);
    expect(records[0].previousHash).toBeNull();
    expect(records[0].hashVersion).toBe(1);
  });

  it('2. sequential chain — 3 writes, verifyChain valid', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    for (let i = 0; i < 3; i++) {
      await audit.log({
        tenantId: tid, eventType: 'TEST', entityType: 'Test',
        entityId: String(i), operation: 'CREATE', payload: { seq: i },
      });
    }

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);

    const records = await prisma.auditLog.findMany({
      where: { tenantId: tid }, orderBy: { createdAt: 'asc' },
    });
    expect(records).toHaveLength(3);
    expect(records[0].previousHash).toBeNull();
    expect(records[1].previousHash).toBe(records[0].currentHash);
    expect(records[2].previousHash).toBe(records[1].currentHash);
  });

  it('2a. every write finds the end of the chain through the index, however long the log', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const asked: string[] = [];
    const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    client.$on('query', e => { asked.push(e.query); });
    try {
      for (const entityId of ['1', '2']) {
        await new AuditService(client).log({ tenantId: tid, eventType: 'TEST', entityType: 'Test', entityId, operation: 'CREATE', payload: {} });
      }
    } finally { await client.$disconnect(); }
    const lookup = asked.find(q => q.includes('"previousHash" ='))!;

    // Prisma sends strings as text. Compared as text, the column's index does not fit and the whole log is read.
    // Which index a nearly empty table is read through is up to PostgreSQL; that the comparison fits one is not.
    const plan = await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe(`PREPARE audit_lookup(text, text) AS ${lookup}`);
      const lines = await tx.$queryRawUnsafe<Array<Record<string, string>>>(`EXPLAIN EXECUTE audit_lookup('${tid}', '${'0'.repeat(64)}')`);
      await tx.$executeRawUnsafe('DEALLOCATE audit_lookup');
      return lines.map(l => l['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/"previousHash" = '0+'::character\(64\)/);
    expect(plan).not.toMatch(/"previousHash"\)?::text/);
  });

  it('2b. a row holding dates, decimals and undefined keys verifies, and still shows tampering', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    // What callers really pass: whole database rows (role grants, new leads) and optional fields.
    await audit.log({
      tenantId: tid, eventType: 'TEST', entityType: 'Test', entityId: '1', operation: 'UPDATE',
      payload: { note: undefined, amount: new Prisma.Decimal('12.50'), list: [null, new Date(0)] },
      beforeState: { createdAt: new Date(), role: { updatedAt: new Date(), description: undefined } },
      afterState: { 10: 'b', 9: 'a', deletedAt: null },
    });
    expect(await audit.verifyChain(tid)).toEqual({ valid: true, errors: [] });

    const row = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: tid } });
    await prisma.auditLog.update({ where: { id: row.id }, data: { beforeState: { ...(row.beforeState as object), createdAt: new Date(1).toISOString() } } });
    expect((await audit.verifyChain(tid)).valid).toBe(false);
  });

  it('3. concurrent writes — 10 parallel, verifyChain valid after', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        audit.log({
          tenantId: tid, eventType: 'CONCURRENT', entityType: 'Test',
          entityId: String(i), operation: 'CREATE', payload: { idx: i },
        })
      )
    );

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);

    const count = await prisma.auditLog.count({ where: { tenantId: tid } });
    expect(count).toBe(10);
  });

  it('4. different tenants do not interfere', async () => {
    const tid1 = tenantId();
    const tid2 = tenantId();
    tenants.push(tid1, tid2);
    await seedTenant(tid1);
    await seedTenant(tid2);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid1, eventType: 'T1', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });
    await audit.log({ tenantId: tid2, eventType: 'T2', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });

    const r1 = await audit.verifyChain(tid1);
    const r2 = await audit.verifyChain(tid2);
    expect(r1.valid).toBe(true);
    expect(r2.valid).toBe(true);
  });

  it('5. tamper detection — modified currentHash breaks link', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid, eventType: 'T', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });
    await audit.log({ tenantId: tid, eventType: 'T', entityType: 'Test', entityId: '2', operation: 'CREATE', payload: {} });

    // Tamper: change the first row's currentHash
    const first = await prisma.auditLog.findFirst({ where: { tenantId: tid }, orderBy: { createdAt: 'asc' } });
    // Must use raw SQL since unique constraint prevents duplicate hashes
    await prisma.$executeRaw`UPDATE "AuditLog" SET "currentHash" = ${'a'.repeat(64)} WHERE "id" = ${first!.id}::uuid`;

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('6. multiple-leaf detection — manually created orphan', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid, eventType: 'T', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });

    // Create an orphan row (previousHash = null = second genesis)
    await prisma.$executeRaw`
      INSERT INTO "AuditLog" ("id", "tenantId", "eventType", "entityType", "entityId", "operation", "payload", "previousHash", "currentHash", "hashVersion")
      VALUES (gen_random_uuid(), ${tid}::uuid, 'ORPHAN', 'Test', 'orphan', 'CREATE', '{}', NULL, ${'b'.repeat(64)}, 0)
    `;

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('genesis'))).toBe(true);
  });

  it('7. duplicate currentHash detected by unique constraint', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid, eventType: 'T', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });

    const existing = await prisma.auditLog.findFirst({ where: { tenantId: tid } });
    // Attempting to insert a duplicate currentHash should fail
    await expect(
      prisma.$executeRaw`
        INSERT INTO "AuditLog" ("id", "tenantId", "eventType", "entityType", "entityId", "operation", "payload", "previousHash", "currentHash", "hashVersion")
        VALUES (gen_random_uuid(), ${tid}::uuid, 'DUP', 'Test', 'dup', 'CREATE', '{}', NULL, ${existing!.currentHash}, 0)
      `
    ).rejects.toThrow();
  });

  it('8. hashVersion=1 content hash verification', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid, eventType: 'V1', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: { key: 'value' } });

    const record = await prisma.auditLog.findFirst({ where: { tenantId: tid } });
    expect(record!.hashVersion).toBe(1);

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(true);
  });

  it('9. hashVersion=0 link-only verification (legacy rows)', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    // Insert a legacy v0 row directly
    await prisma.$executeRaw`
      INSERT INTO "AuditLog" ("id", "tenantId", "eventType", "entityType", "entityId", "operation", "payload", "previousHash", "currentHash", "hashVersion")
      VALUES (gen_random_uuid(), ${tid}::uuid, 'LEGACY', 'Test', 'legacy', 'CREATE', '{}', NULL, ${'c'.repeat(64)}, 0)
    `;

    const audit = new AuditService(prisma);
    const result = await audit.verifyChain(tid);
    // v0 rows are link-verified only — content hash is not checked
    expect(result.valid).toBe(true);
  });

  it('10. disconnected row detection', async () => {
    const tid = tenantId();
    tenants.push(tid);
    await seedTenant(tid);

    const audit = new AuditService(prisma);
    await audit.log({ tenantId: tid, eventType: 'T', entityType: 'Test', entityId: '1', operation: 'CREATE', payload: {} });

    // Insert a row with a previousHash that doesn't match any currentHash (disconnected)
    await prisma.$executeRaw`
      INSERT INTO "AuditLog" ("id", "tenantId", "eventType", "entityType", "entityId", "operation", "payload", "previousHash", "currentHash", "hashVersion")
      VALUES (gen_random_uuid(), ${tid}::uuid, 'DISCONNECTED', 'Test', 'disc', 'CREATE', '{}', ${'d'.repeat(64)}, ${'e'.repeat(64)}, 0)
    `;

    const result = await audit.verifyChain(tid);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('disconnected'))).toBe(true);
  });
});
