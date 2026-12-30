/**
 * Signup / Org Initiation — Integration Tests
 *
 * Proves POST /api/v1/auth/signup/finish atomically provisions Tenant + User + admin
 * role assignment, rolls back completely on mid-transaction failure, and is
 * idempotent under duplicate and concurrent requests.
 *
 * Runs against the real Express router and PostgreSQL — no mocks (except the
 * deliberate injected failure used for rollback testing).
 */

import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import express, { Request, Response, NextFunction } from 'express';

import { createAuthRouter } from '../../src/routes/auth.router';
import { AppException } from '../../src/types/exceptions';
import { TokenService } from '../../src/services/auth/TokenService';
import { openWorld, World } from '../helpers/world';
import { PRESET_ROLES } from '../../src/domain/preset-roles';

const prisma = new PrismaClient();

let w: World;

const EMAIL_A = `signup-test-a-${crypto.randomUUID().slice(0, 8)}@example.com`;
const EMAIL_B = `signup-test-b-${crypto.randomUUID().slice(0, 8)}@example.com`;

function makeTestApp(client: PrismaClient) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', createAuthRouter(client));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) {
      res.status(err.httpStatus).json({ code: err.code, message: err.message });
      return;
    }
    const detail = err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err);
    console.error('[signup-test] Unhandled route error:', detail);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error', detail });
  });
  return app;
}

/** Opens a firm through the link in the letter, the only way there is. */
async function openFirm(email: string, url = w.base): Promise<{ status: number; body: any }> {
  const token = crypto.randomUUID();
  await prisma.signupRequest.create({ data: { email, tokenHash: new TokenService().hashToken(token), expiresAt: new Date(Date.now() + 60_000), data: { companyName: companyOf(email), name: 'Asha Rao', phone: '+919825010001', age: 34 } } });
  const res = await fetch(`${url}/api/v1/auth/signup/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, password: 'Mango-Tree-41-Lane' }) });
  const body = await res.json() as any;
  if (body.data?.firm) w.track(body.data.firm.id);
  return { status: res.status, body };
}
const companyOf = (email: string) => `Test Co ${email.slice(12, 20)}`;

beforeAll(async () => { w = await openWorld(); });
afterAll(async () => {
  await prisma.signupRequest.deleteMany({ where: { email: { in: [EMAIL_A, EMAIL_B] } } });
  await w.close();
  await prisma.$disconnect();
});

describe('POST /api/v1/auth/signup/finish', () => {
  it('creates tenant + user + admin role assignment atomically', async () => {
    const { status, body } = await openFirm(EMAIL_A);
    expect(status).toBe(201);
    expect(body.success).toBe(true);

    const user = await prisma.user.findFirst({ where: { email: EMAIL_A } });
    expect(user).not.toBeNull();

    const tenant = await prisma.tenant.findUnique({ where: { id: user!.tenantId } });
    expect(tenant).not.toBeNull();
    expect(tenant!.status).toBe('ACTIVE');

    // The user must be the org administrator — this is the regression this
    // suite exists to prevent.
    const role = await prisma.role.findFirst({
      where: { tenantId: tenant!.id, name: 'Organization Admin', deletedAt: null },
    });
    expect(role).not.toBeNull();
    expect(role!.isSystem).toBe(true);

    const userRole = await prisma.userRole.findUnique({
      where: { userId_roleId: { userId: user!.id, roleId: role!.id } },
    });
    expect(userRole).not.toBeNull();
    expect(userRole!.scopeType).toBe('ORGANIZATION');

    expect(await prisma.componentStatusList.findMany({ where: { tenantId: tenant!.id }, select: { isDefault: true, _count: { select: { statuses: true } } } })).toEqual([{ isDefault: true, _count: { statuses: 20 } }]);
    // Admin role carries every permission in the system
    const permissionCount = await prisma.permission.count();
    const rolePermissionCount = await prisma.rolePermission.count({ where: { roleId: role!.id } });
    expect(rolePermissionCount).toBe(permissionCount);

    // RBAC scaffolding attached to the user
    expect(user!.departmentId).not.toBeNull();
    expect(user!.teamId).not.toBeNull();
    const dept = await prisma.department.findUnique({ where: { id: user!.departmentId! } });
    expect(dept!.tenantId).toBe(tenant!.id);

    // Audit chain connects FIRM_OPENED → RBAC init entries
    const registered = await prisma.auditLog.findFirst({
      where: { tenantId: tenant!.id, eventType: 'FIRM_OPENED' },
    });
    expect(registered).not.toBeNull();
    // Chain continuity within THIS org's provisioning entries. The first
    // RBAC entry must chain directly onto FIRM_OPENED. (The global tip
    // can't be compared — parallel suites append to the same chain.)
    const deptAudit = await prisma.auditLog.findFirst({
      where: { tenantId: tenant!.id, eventType: 'department_created' },
    });
    expect(deptAudit).not.toBeNull();
    expect(deptAudit!.previousHash).toBe(registered!.currentHash);
    const roleAssigned = await prisma.auditLog.findFirst({
      where: { tenantId: tenant!.id, eventType: 'role_assigned' },
    });
    expect(roleAssigned).not.toBeNull();
    expect(roleAssigned!.previousHash).not.toBeNull();

    // Every preset exists from day one with its exact grants; the new user gets none of them.
    const presets = await prisma.role.findMany({
      where: { tenantId: tenant!.id, isSystem: false },
      select: { name: true, permissions: { select: { permission: { select: { slug: true } } } } },
    });
    expect(Object.fromEntries(presets.map(r => [r.name, r.permissions.map(p => p.permission.slug).sort()])))
      .toEqual(Object.fromEntries(Object.entries(PRESET_ROLES).map(([n, slugs]) => [n, [...slugs].sort()])));
    expect(await prisma.userRole.count({ where: { userId: user!.id } })).toBe(1);

    const initialized = await prisma.auditLog.findMany({
      where: { tenantId: tenant!.id, eventType: 'permissions_initialized' },
    });
    expect(initialized).toHaveLength(1);
    expect([...(initialized[0].payload as { presetRoles: string[] }).presetRoles].sort())
      .toEqual(Object.keys(PRESET_ROLES).sort());
  });

  it('returns 409 and creates nothing when the email already exists', async () => {
    const tenantsBefore = await prisma.tenant.count();
    const usersBefore = await prisma.user.count({ where: { email: EMAIL_A } });

    const { status, body } = await openFirm(EMAIL_A);
    expect(status).toBe(409);
    expect(body.code).toBe('USER_EXISTS');

    expect(await prisma.tenant.count()).toBe(tenantsBefore);
    expect(await prisma.user.count({ where: { email: EMAIL_A } })).toBe(usersBefore);
  });

  it('serializes concurrent same-email signups into exactly one org', async () => {
    const results = await Promise.allSettled([
      openFirm(EMAIL_B),
      openFirm(EMAIL_B),
    ]);
    const settled = results.map(r => (r.status === 'fulfilled' ? r.value : null)).filter(Boolean);

    const created = settled.filter(r => r!.status === 201);
    const conflicted = settled.filter(r => r!.status === 409);
    expect(created.length).toBe(1);
    expect(conflicted.length).toBe(1);

    const users = await prisma.user.findMany({ where: { email: EMAIL_B } });
    expect(users.length).toBe(1);
    const roles = await prisma.role.findMany({ where: { tenantId: users[0].tenantId } });
    expect(roles.length).toBeGreaterThanOrEqual(1); // exactly one admin role was created for it

    const adminRoles = await prisma.role.findMany({
      where: { tenantId: users[0].tenantId, name: 'Organization Admin' },
    });
    expect(adminRoles.length).toBe(1);
  });

  it.each(['department', 'userRole'])('rolls back the entire transaction when %s.create fails', async (model) => {
    // Proxy that poisons one model's create inside every transaction started
    // by the wrapped client — simulating an RBAC-init DB failure after the
    // User row (and, for userRole, the preset roles) has already been written.
    function poisonCreate<T extends object>(client: T): T {
      return new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (fn: (tx: any) => Promise<unknown>, ...rest: unknown[]) =>
              Reflect.get(target, prop, receiver).call(
                target,
                (tx: any) =>
                  fn(new Proxy(tx, {
                    get(txTarget, txProp) {
                      if (txProp === model) {
                        return {
                          create: async () => { throw new Error('INJECTED_FAILURE'); },
                        };
                      }
                      return Reflect.get(txTarget, txProp);
                    },
                  })),
                ...rest
              );
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as T;
    }

    const poisonedPrisma = poisonCreate(prisma);
    const poisonedApp = makeTestApp(poisonedPrisma);
    const poisonedServer = await new Promise<http.Server>((resolve) => {
      const s = poisonedApp.listen(0, () => resolve(s));
    });
    const poisonedUrl = `http://127.0.0.1:${(poisonedServer.address() as { port: number }).port}`;

    try {
      const email = `signup-test-fail-${crypto.randomUUID().slice(0, 8)}@example.com`;
      const res = await openFirm(email, poisonedUrl);
      expect(res.status).toBe(500);

      // Nothing may persist — no orphaned tenant, user, role, or audit rows.
      expect(await prisma.user.count({ where: { email } })).toBe(0);
      const orphans = await prisma.tenant.findMany({
        where: { name: companyOf(email) },
      });
      expect(orphans.length).toBe(0);
      await prisma.signupRequest.deleteMany({ where: { email } });
    } finally {
      await new Promise<void>((resolve) => poisonedServer.close(() => resolve()));
    }
  });
});
