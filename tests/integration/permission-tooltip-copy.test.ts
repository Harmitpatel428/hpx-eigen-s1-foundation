/**
 * Permission tooltip copy on the permission list APIs (HTTP integration: real app, PostgreSQL).
 *
 * GET /roles/permissions/all and GET /roles/:id/permissions additionally return when_on, when_off and
 * example (null when a row has no copy). Every pre-existing key and value is unchanged, and so is the
 * authorization outcome (role:view still required).
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';

import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { PERMISSION_COPY } from '../../prisma/permission-copy';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
const pw = bcryptjs.hashSync('Password1!', 4);
const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.12`; };
const KEYS = ['description', 'example', 'id', 'module', 'slug', 'when_off', 'when_on'];
const CATALOG_SLUG = 'lead:view';
const TEMP_SLUG = `test:tooltip-null:${uid().slice(0, 8)}`;

let server: http.Server;
let baseUrl: string;
const tenantId = uid();
let viewer: string;
let outsider: string;
let roleId: string;
let tempPermId: string;

async function get(path: string, token: string) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, { headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body: any = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  await prisma.tenant.create({ data: { id: tenantId, name: `tooltip-copy-${tenantId.slice(0, 8)}` } });
  tempPermId = (await prisma.permission.create({ data: { slug: TEMP_SLUG, module: 'Test', description: 'Temporary row with no tooltip copy' } })).id;

  const perms = await prisma.permission.findMany({ where: { slug: { in: ['role:view', CATALOG_SLUG] } } });
  expect(perms).toHaveLength(2);
  roleId = (await prisma.role.create({ data: { tenantId, name: 'Tooltip viewer' } })).id;
  await prisma.rolePermission.createMany({ data: [...perms.map(p => ({ roleId, permissionId: p.id })), { roleId, permissionId: tempPermId }] });

  const mkUser = async (label: string) => {
    const u = await prisma.user.create({ data: { id: uid(), tenantId, email: `${label}-${uid().slice(0, 6)}@test.invalid`, password: pw, status: UserStatus.ACTIVE, firstName: label } });
    const sessionId = uid();
    await prisma.session.create({ data: {
      id: sessionId, userId: u.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
  };
  const v = await mkUser('viewer');
  await prisma.userRole.create({ data: { userId: v.id, roleId, scopeType: ScopeType.ORGANIZATION } });
  viewer = v.token;
  outsider = (await mkUser('outsider')).token;
}, 60_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
  await prisma.rolePermission.deleteMany({ where: { OR: [{ role: { tenantId } }, { permissionId: tempPermId }] } }).catch(() => {});
  await prisma.permission.deleteMany({ where: { slug: TEMP_SLUG } }).catch(() => {});
  await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  await Promise.all([prisma.$disconnect(), appPrisma.$disconnect()]);
}, 60_000);

/** The row as the DB holds it, in the response shape: the four original keys plus the copy. */
async function expectedRow(slug: string) {
  const p = await prisma.permission.findUniqueOrThrow({ where: { slug } });
  return { id: p.id, slug: p.slug, module: p.module, description: p.description, when_on: p.when_on, when_off: p.when_off, example: p.example };
}

describe.each([
  ['GET /roles/permissions/all', () => '/roles/permissions/all'],
  ['GET /roles/:id/permissions', () => `/roles/${roleId}/permissions`],
])('%s', (_name, path) => {
  it('returns the seeded copy for a catalog permission, original keys unchanged', async () => {
    const r = await get(path(), viewer);
    expect(r.status).toBe(200);
    const row = (r.body as any[]).find(p => p.slug === CATALOG_SLUG);
    expect(Object.keys(row).sort()).toEqual(KEYS);
    expect(row).toEqual(await expectedRow(CATALOG_SLUG));
    expect(row).toMatchObject(PERMISSION_COPY[CATALOG_SLUG]);
  });

  it('returns null copy fields for a permission row with no copy', async () => {
    const r = await get(path(), viewer);
    const row = (r.body as any[]).find(p => p.slug === TEMP_SLUG);
    expect(Object.keys(row).sort()).toEqual(KEYS);
    expect(row).toEqual({ id: tempPermId, slug: TEMP_SLUG, module: 'Test', description: 'Temporary row with no tooltip copy', when_on: null, when_off: null, example: null });
  });

  it('every row carries exactly the seven keys', async () => {
    const r = await get(path(), viewer);
    expect((r.body as any[]).length).toBeGreaterThan(0);
    for (const row of r.body as any[]) expect(Object.keys(row).sort()).toEqual(KEYS);
  });

  it('still requires role:view (403 without it)', async () => {
    expect((await get(path(), outsider)).status).toBe(403);
  });
});

it('every catalog permission is seeded with non-empty copy', async () => {
  const rows = await prisma.permission.findMany({ where: { slug: { in: Object.keys(PERMISSION_COPY) } } });
  expect(rows).toHaveLength(Object.keys(PERMISSION_COPY).length);
  for (const p of rows) expect({ slug: p.slug, when_on: p.when_on, when_off: p.when_off, example: p.example }).toEqual({ slug: p.slug, ...PERMISSION_COPY[p.slug] });
});
