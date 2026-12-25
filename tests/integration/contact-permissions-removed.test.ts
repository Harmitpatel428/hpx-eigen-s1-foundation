/**
 * The Contacts page went (2026-12-25), and with it the contact:* permissions and /api/v1/contacts
 * (HTTP integration: real app, PostgreSQL, no mocks). People on a client live under
 * /leads/:leadId/contacts and follow lead:view / lead:edit.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { createPresetRoles } from '../../src/domain/preset-roles';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
const tenantId = uid();
let server: http.Server;
let baseUrl: string;
let admin: { id: string; token: string };
let exec: { id: string; token: string };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function mkUser(roleId: string) {
  const user = await prisma.user.create({ data: {
    tenantId, email: `${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, firstName: 'T',
  } });
  await prisma.userRole.create({ data: { userId: user.id, roleId, scopeType: ScopeType.ORGANIZATION } });
  const session = await prisma.session.create({ data: {
    userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
    ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
  } });
  return { id: user.id, token: jwt.sign({ sessionId: session.id, userId: user.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
}

const mkLead = (ownerId: string, deletedAt?: Date) => prisma.lead.create({ data: {
  tenantId, ownerId, deletedAt, firstName: 'Lead', lastName: 'Cpr', email: `${uid()}@cpr.invalid`,
} });
const mkContact = (leadId: string) => prisma.contact.create({ data: { tenantId, leadId, firstName: 'Main', lastName: 'Cpr', isMain: true } });

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await prisma.tenant.create({ data: { id: tenantId, name: 'contact permissions removed' } });
  const permissions = await prisma.permission.findMany({ select: { id: true, slug: true } });
  const adminRole = await prisma.role.create({ data: { tenantId, name: 'Organization Admin', isSystem: true } });
  await prisma.rolePermission.createMany({ data: permissions.map(p => ({ roleId: adminRole.id, permissionId: p.id })) });
  await prisma.$transaction(tx => createPresetRoles(tx, tenantId, permissions));
  const execRole = await prisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId, name: 'Sales Executive' } } });
  admin = await mkUser(adminRole.id);
  exec = await mkUser(execRole.id);
}, 60_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.contact.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.notification.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 60_000);

describe('contact:* permissions and /contacts are gone', () => {
  it('the catalogue in the database has no contact:* permission', async () => {
    const left = await prisma.permission.findMany({ where: { slug: { startsWith: 'contact:' } }, select: { slug: true } });
    expect(left).toEqual([]);
  });

  it('/contacts answers 404 to an Organization Admin', async () => {
    expect((await call('GET', '/contacts', admin.token)).status).toBe(404);
    expect((await call('POST', '/contacts', admin.token, { firstName: 'A', lastName: 'B' })).status).toBe(404);
  });
});

describe('people on a client keep working', () => {
  it('a preset Sales Executive lists, adds, edits and removes people on its own lead, not on another one', async () => {
    const own = await mkLead(exec.id);
    const foreign = await mkLead(admin.id);
    const path = `/leads/${own.id}/contacts`;
    const added = await call('POST', path, exec.token, { firstName: 'Nita', lastName: 'Shah' });
    expect(added.status).toBe(201);
    const { id } = added.body.data.find((c: any) => c.firstName === 'Nita');
    expect((await call('PUT', `${path}/${id}`, exec.token, { firstName: 'Neeta', lastName: 'Shah' })).status).toBe(200);
    const listed = await call('GET', path, exec.token);
    expect([listed.status, listed.body.data.some((c: any) => c.firstName === 'Neeta')]).toEqual([200, true]);
    expect((await call('DELETE', `${path}/${id}`, exec.token)).status).toBe(200);
    expect((await call('GET', `/leads/${foreign.id}/contacts`, exec.token)).status).toBe(404);
  });

  it("a purged lead's people are deleted with it, never left behind without a lead (single and bulk)", async () => {
    const single = await mkLead(admin.id, new Date());
    const bulk = await mkLead(admin.id, new Date());
    const people = [await mkContact(single.id), await mkContact(bulk.id)];
    expect((await call('DELETE', `/leads/${single.id}/permanent`, admin.token)).status).toBe(204);
    expect((await call('POST', '/leads/bulk-permanent-delete', admin.token, { ids: [bulk.id] })).status).toBe(200);
    expect(await prisma.lead.count({ where: { id: { in: [single.id, bulk.id] } } })).toBe(0);
    for (const { id } of people) expect((await prisma.contact.findUnique({ where: { id } }))?.deletedAt).toBeInstanceOf(Date);
  });
});
