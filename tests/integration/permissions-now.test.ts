/**
 * What someone may do is what the database says at this moment. It used to be remembered in Redis for an hour, and a
 * right taken away while Redis was out of reach worked again once Redis came back (30/12/2026).
 */
import 'dotenv/config';
import { randomUUID } from 'crypto';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals'; // not jest: only the global one is lifted above the imports
import { PrismaClient, ScopeType } from '@prisma/client';
import { PermissionService } from '../../src/services/permission.service';
import type { Person, World } from '../helpers/world';

/** A Redis that remembers everything it was told and never hears that a role has changed. */
const remembered = new Map<string, string>();
jest.mock('../../src/redis', () => ({
  ...(jest.requireActual('../../src/redis') as object),
  redisGet: async (key: string) => remembered.get(key) ?? null,
  redisSet: async (key: string, value: string) => { remembered.set(key, value); },
  redisIncr: async () => null,
}));

let w: World, a: { id: string }, b: { id: string }, owner: Person;
beforeAll(async () => {
  w = await (require('../helpers/world') as typeof import('../helpers/world')).openWorld();
  [a, b] = [await w.firm('Permissions Now A'), await w.firm('Permissions Now B')];
  owner = await w.staff(a, 'admin');
}, 60_000);
afterAll(() => w.close(), 60_000);

const roleOf = async (person: Person) => (await w.prisma.userRole.findFirstOrThrow({ where: { userId: person.id } })).roleId;
const look = async (as: Person) => (await w.call('GET', '/leads', { as })).status;

describe('a right that is taken away is gone at the next request', () => {
  it.each([
    ['the role is taken from the person', async (p: Person) => w.call('DELETE', `/roles/${await roleOf(p)}/users/${p.id}`, { as: owner })],
    ['the permission is taken from the role', async (p: Person) => {
      const { id } = await w.prisma.permission.findUniqueOrThrow({ where: { slug: 'lead:view' } });
      return w.call('DELETE', `/roles/${await roleOf(p)}/permissions/${id}`, { as: owner });
    }],
    ['the role is deleted', async (p: Person) => w.call('DELETE', `/roles/${await roleOf(p)}`, { as: owner })],
  ])('%s', async (_, take) => {
    const person = await w.staff(a, ['lead:view']);
    expect(await look(person)).toBe(200);
    expect((await take(person)).status).toBeLessThan(300);
    expect(await look(person)).toBe(403);
  });

  it('and a right that is given works at the next request', async () => {
    const person = await w.staff(a, ['doc:view']);
    expect(await look(person)).toBe(403);
    const { id } = await w.prisma.permission.findUniqueOrThrow({ where: { slug: 'lead:view' } });
    expect((await w.call('POST', `/roles/${await roleOf(person)}/permissions`, { as: owner, body: { permissionId: id } })).status).toBe(201);
    expect(await look(person)).toBe(200);
  });
});

describe('the answer itself', () => {
  const give = async (person: Person, tenantId: string, slugs: string[], scopeType: ScopeType, deletedAt: Date | null = null) => {
    const permissions = await w.prisma.permission.findMany({ where: { slug: { in: slugs } }, select: { id: true } });
    const role = await w.prisma.role.create({ data: { tenantId, name: `Extra ${randomUUID()}`, deletedAt, permissions: { create: permissions.map(({ id }) => ({ permissionId: id })) } } });
    await w.prisma.userRole.create({ data: { userId: person.id, roleId: role.id, scopeType } });
  };

  it('takes the widest reach of each permission, whatever the order', async () => {
    const service = new PermissionService(w.prisma), steps: ScopeType[] = ['OWN', 'TEAM', 'DEPARTMENT', 'ORGANIZATION'];
    for (const one of steps) for (const other of steps) {
      const person = await w.staff(a, ['lead:view', 'doc:view'], {}, one);
      await give(person, a.id, ['lead:view'], other);
      expect(await service.getPermissionManifest(person.id, a.id)).toEqual({ 'lead:view': steps[Math.max(steps.indexOf(one), steps.indexOf(other))], 'doc:view': one });
    }
  });

  it("leaves out another firm's role and a deleted one", async () => {
    const service = new PermissionService(w.prisma), person = await w.staff(a, ['lead:view'], {}, 'OWN');
    await give(person, b.id, ['lead:view', 'invoice:view'], 'ORGANIZATION');
    await give(person, a.id, ['payment:view'], 'ORGANIZATION', new Date());
    expect(await service.getPermissionManifest(person.id, a.id)).toEqual({ 'lead:view': 'OWN' });
  });

  it('is empty for someone without a role, and for nobody', async () => {
    const service = new PermissionService(w.prisma), person = await w.staff(a, []);
    expect(await service.getPermissionManifest(person.id, a.id)).toEqual({});
    expect(await service.getPermissionManifest(randomUUID(), a.id)).toEqual({});
  });

  it('takes one question, and not one to Redis', async () => {
    let questions = 0;
    const db = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    db.$on('query', ({ query }) => { if (/^\s*SELECT/i.test(query)) questions++; });
    const person = await w.staff(a, ['lead:view']);
    await db.$connect();
    questions = 0; remembered.clear();
    await new PermissionService(db).getPermissionManifest(person.id, a.id);
    await new Promise((done) => setTimeout(done, 50));
    expect(questions).toBe(1);
    expect(remembered.size).toBe(0);
    await db.$disconnect();
  });
});
