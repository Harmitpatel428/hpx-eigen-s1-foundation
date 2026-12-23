/**
 * Preset roles — the lock on their permission lists, and createPresetRoles (PostgreSQL).
 *
 * Presets are applied once, when the role is created. An admin's later edits are theirs.
 * The access matrix at the end drives the real app as users holding the real presets.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect, jest } from '@jest/globals';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import { Readable } from 'stream';
import { DocCaseStatus, ProcessHandoffState, ScopeType, UserStatus } from '@prisma/client';

import app from '../../src/app';
import { prisma } from '../../src/db';
import { storageService } from '../../src/services/storage.service';
import { PRESET_ROLES, createPresetRoles } from '../../src/domain/preset-roles';
import { PERMISSION_COPY } from '../../prisma/permission-copy';

// Written out on purpose: any preset edit has to show up here as a reviewable diff.
const EXPECTED: Record<string, string[]> = {
  'Sales Manager': [
    'activity:create', 'activity:delete', 'activity:edit', 'activity:view',
    'contact:create', 'contact:delete', 'contact:edit', 'contact:view',
    'department:view',
    'lead:assign', 'lead:create', 'lead:delete', 'lead:edit', 'lead:view', 'lead:view:assigned-by-me',
    'opportunity:create', 'opportunity:delete', 'opportunity:edit', 'opportunity:view',
    'team:view', 'user:view',
  ],
  'Sales Executive': [
    'activity:create', 'activity:edit', 'activity:view',
    'contact:create', 'contact:edit', 'contact:view',
    'lead:create', 'lead:edit', 'lead:view',
    'opportunity:create', 'opportunity:edit', 'opportunity:view',
  ],
  'Process': ['process:return', 'process:view'],
  'Process Manager': [
    'case-stage:complete', 'case-stage:override', 'case-stage:pause', 'case-stage:reopen',
    'case-stage:resume', 'case-stage:start',
    'case-timeline:manage', 'case-timeline:view', 'case-type:view',
    'process:accept', 'process:activity:write', 'process:assign', 'process:assignable',
    'process:case:complete', 'process:case:view-all', 'process:requirement:annotate',
    'process:return', 'process:view',
    'sla:unlock', 'user:view',
  ],
  'Process Executive': [
    'case-stage:complete', 'case-stage:pause', 'case-stage:reopen', 'case-stage:resume', 'case-stage:start',
    'case-timeline:view', 'case-type:view',
    'process:activity:write', 'process:assignable', 'process:requirement:annotate',
    'process:return', 'process:view',
  ],
  'Documentation Manager': [
    'doc:case:view-all', 'doc:view', 'lead:assign', 'lead:receive:documentation', 'lead:view',
  ],
};

const NAMES = Object.keys(EXPECTED).sort();

const tenantIds: string[] = [];
let catalogue: { id: string; slug: string }[];

async function makeTenant(): Promise<string> {
  const id = crypto.randomUUID();
  await prisma.tenant.create({ data: { id, name: `preset-roles-${id.slice(0, 8)}` } });
  tenantIds.push(id);
  return id;
}

const run = (tenantId: string, permissions = catalogue) =>
  prisma.$transaction((tx) => createPresetRoles(tx, tenantId, permissions));

/** role name -> sorted permission slugs, for every role of the tenant. */
async function grants(tenantId: string): Promise<Record<string, string[]>> {
  const roles = await prisma.role.findMany({
    where: { tenantId },
    select: { name: true, permissions: { select: { permission: { select: { slug: true } } } } },
  });
  return Object.fromEntries(roles.map(r => [r.name, r.permissions.map(p => p.permission.slug).sort()]));
}

beforeAll(async () => {
  catalogue = await prisma.permission.findMany({ select: { id: true, slug: true } });
});

afterAll(async () => {
  const where = { tenantId: { in: tenantIds } };
  await prisma.auditLog.deleteMany({ where });
  await prisma.session.deleteMany({ where });
  await prisma.docCase.deleteMany({ where }); // cascades requirements, files, assignments, events
  await prisma.caseType.deleteMany({ where });
  await prisma.lead.deleteMany({ where });
  await prisma.userRole.deleteMany({ where: { user: where } });
  await prisma.user.deleteMany({ where });
  await prisma.role.deleteMany({ where: { tenantId: { in: tenantIds } } }); // cascades RolePermission
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
});

describe('preset lock', () => {
  it('holds exactly the expected permissions for every preset', () => {
    const actual = Object.fromEntries(Object.entries(PRESET_ROLES).map(([n, s]) => [n, [...s].sort()]));
    expect(actual).toEqual(EXPECTED);
  });

  it('uses only catalogued permissions and no admin-only one', () => {
    const slugs = Object.values(PRESET_ROLES).flat();
    expect(slugs.filter(s => !(s in PERMISSION_COPY))).toEqual([]);
    expect(slugs.filter(s => ['role:manage', 'user:manage', 'user:password:reset'].includes(s))).toEqual([]);
  });
});

describe('createPresetRoles', () => {
  it('creates all 6 presets with their exact grants, then leaves admin edits alone', async () => {
    const tenantId = await makeTenant();
    expect((await run(tenantId)).sort()).toEqual(NAMES);
    expect(await grants(tenantId)).toEqual(EXPECTED);

    const manager = await prisma.role.findFirstOrThrow({ where: { tenantId, name: 'Process Manager' } });
    const id = (slug: string) => catalogue.find(p => p.slug === slug)!.id;
    await prisma.rolePermission.deleteMany({ where: { roleId: manager.id, permissionId: id('sla:unlock') } });
    await prisma.rolePermission.create({ data: { roleId: manager.id, permissionId: id('lead:view') } });
    const edited = await grants(tenantId);

    expect(await run(tenantId)).toEqual([]);
    expect(await grants(tenantId)).toEqual(edited);
  });

  it('recreates a deleted preset role, and does not revive a soft-deleted one', async () => {
    const tenantId = await makeTenant();
    await run(tenantId);
    await prisma.role.delete({ where: { tenantId_name: { tenantId, name: 'Process' } } });
    const soft = await prisma.role.update({
      where: { tenantId_name: { tenantId, name: 'Sales Executive' } },
      data: { deletedAt: new Date() },
    });

    expect(await run(tenantId)).toEqual(['Process']);
    expect(await grants(tenantId)).toEqual(EXPECTED);
    expect((await prisma.role.findUniqueOrThrow({ where: { id: soft.id } })).deletedAt).not.toBeNull();
  });

  it('skips only the presets the given catalogue cannot satisfy', async () => {
    const tenantId = await makeTenant();
    const created = await run(tenantId, catalogue.filter(p => p.slug !== 'contact:view'));
    const expected = NAMES.filter(n => !EXPECTED[n].includes('contact:view'));
    expect(created.sort()).toEqual(expected);
    expect(Object.keys(await grants(tenantId)).sort()).toEqual(expected);
  });

  it("leaves another tenant's roles untouched", async () => {
    const other = await makeTenant();
    await prisma.role.create({ data: { tenantId: other, name: 'Process Manager' } });
    await run(await makeTenant());
    expect(await grants(other)).toEqual({ 'Process Manager': [] });
  });
});

describe('access matrix: preset roles against the real app', () => {
  const FILE = Buffer.from('%PDF-1.7 matrix');
  let server: http.Server;
  let baseUrl: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {}; // fills the :placeholders in paths and bodies

  async function call(who: string, method: string, path: string, body?: object) {
    const fill = (s: string) => s.replace(/:(\w+)/g, (_, k: string) => ids[k]);
    const res = await fetch(`${baseUrl}/api/v1${fill(path)}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
      ...(body ? { body: JSON.stringify(body, (_, v) => (typeof v === 'string' && v.startsWith(':') ? fill(v) : v)) } : {}),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(buf.toString()) : null;
    return { status: res.status, buf, json };
  }

  async function mkUser(who: string, tenantId: string, roleName?: string) {
    const user = await prisma.user.create({
      data: { tenantId, email: `matrix-${crypto.randomUUID()}@test.invalid`, password: 'unused', status: UserStatus.ACTIVE },
    });
    if (roleName) {
      const role = await prisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId, name: roleName } } });
      await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.OWN } });
    }
    const sessionId = crypto.randomUUID();
    await prisma.session.create({
      data: {
        id: sessionId, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
        refreshTokenHash: crypto.createHash('sha256').update(sessionId).digest('hex'),
      },
    });
    tokens[who] = jwt.sign({ sessionId, userId: user.id, tenantId }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    return user.id;
  }

  async function mkCase(tenantId: string, createdBy: string, data: { processAssignedTo?: string; pending?: boolean } = {}) {
    const lead = await prisma.lead.create({ data: { tenantId, firstName: 'Mx', lastName: 'Client' } });
    const c = await prisma.docCase.create({
      data: {
        tenantId, leadId: lead.id, createdBy, processAssignedTo: data.processAssignedTo,
        status: data.pending ? DocCaseStatus.PENDING_PROCESS_REVIEW : DocCaseStatus.TRANSFERRED_TO_PROCESS,
        processHandoffState: data.pending ? ProcessHandoffState.PENDING_REVIEW : ProcessHandoffState.ACCEPTED,
      },
    });
    return c.id;
  }

  beforeAll(async () => {
    jest.spyOn(storageService, 'getObject').mockImplementation(async () => ({
      body: Readable.from(FILE), contentLength: FILE.length, contentRange: undefined, contentType: 'application/pdf', etag: '"e"',
    }) as never);
    jest.spyOn(storageService, 'getObjectStream').mockImplementation(async () => Readable.from(FILE) as never);

    const tenantId = await makeTenant();
    const otherTenantId = await makeTenant();
    await run(tenantId);
    await run(otherTenantId);
    // Signup creates this one, not the presets: the actor for the roles API.
    await prisma.role.create({
      data: {
        tenantId, name: 'Organization Admin', isSystem: true,
        permissions: { create: catalogue.map(p => ({ permissionId: p.id })) },
      },
    });

    await mkUser('admin', tenantId, 'Organization Admin');
    ids.manager = await mkUser('manager', tenantId, 'Process Manager');
    ids.exec = await mkUser('exec', tenantId, 'Process Executive');
    const exec2 = await mkUser('exec2', tenantId, 'Process Executive');
    await mkUser('docManager', tenantId, 'Documentation Manager');
    await mkUser('salesManager', tenantId, 'Sales Manager');
    await mkUser('salesExec', tenantId, 'Sales Executive');
    ids.multi = await mkUser('multi', tenantId, 'Process Manager');
    await mkUser('noRole', tenantId);
    const foreign = await mkUser('foreignManager', otherTenantId, 'Process Manager');

    ids.case = await mkCase(tenantId, ids.manager, { processAssignedTo: ids.manager });
    ids.pending = await mkCase(tenantId, ids.manager, { pending: true });
    ids.foreignCase = await mkCase(otherTenantId, foreign, { processAssignedTo: foreign });

    const requirement = await prisma.docCaseDocument.create({ data: { tenantId, caseId: ids.case, name: 'PAN card' } });
    const file = await prisma.document.create({
      data: {
        tenantId, caseId: ids.case, requirementId: requirement.id, category: 'GENERAL', name: 'pan', originalFilename: 'pan.pdf',
        storageKey: `matrix/${crypto.randomUUID()}`, mimeType: 'application/pdf', sizeBytes: FILE.length,
        sourceChannel: 'FIRM_UPLOAD', uploadedByParty: 'FIRM',
      },
    });
    ids.requirement = requirement.id;
    ids.file = file.id;

    const caseType = await prisma.caseType.create({ data: { tenantId, key: `mx-${tenantId.slice(0, 8)}`, name: 'Policy', status: 'ACTIVE' } });
    const policy = await prisma.docCasePolicyAssignment.create({ data: { tenantId, caseId: ids.case, caseTypeId: caseType.id } });
    for (const [key, assignedTo] of [['mine', ids.exec], ['theirs', exec2]]) {
      const component = await prisma.caseTypeComponent.create({ data: { tenantId, caseTypeId: caseType.id, name: key } });
      const selection = await prisma.docCasePolicyComponent.create({
        data: { tenantId, caseId: ids.case, policyAssignmentId: policy.id, componentId: component.id, assignedTo },
      });
      ids[key] = selection.id;
    }

    server = http.createServer(app);
    await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>(res => server.close(() => res()));
    jest.restoreAllMocks();
  });

  type Row = [who: string, method: string, path: string, status: number, body?: object];

  // Every route a row denies, each shown here to work for someone allowed. Order matters: accept, assign, complete.
  const ALLOWED: Row[] = [
    ['manager', 'GET', '/process/cases', 200],
    ['manager', 'GET', '/process/cases/:case', 200],
    ['foreignManager', 'GET', '/process/cases/:foreignCase', 200],
    ['manager', 'POST', '/process/cases/:pending/accept', 200],
    ['manager', 'POST', '/process/cases/:pending/assign', 200, { assigneeUserId: ':manager' }],
    ['manager', 'POST', '/process/cases/:pending/complete', 200],
    ['manager', 'GET', '/process/files/:file/content', 200],
    ['manager', 'GET', '/process/cases/:case/documents/download-all', 200],
    ['exec', 'GET', '/process/components/mine', 200],
    ['exec', 'GET', '/process/components/:mine', 200],
    ['manager', 'GET', '/process/components/:theirs', 200],
    ['docManager', 'GET', '/documentation/cases', 200],
    ['docManager', 'GET', '/documentation/cases/:case', 200],
    ['docManager', 'GET', '/documentation/files/:file/content', 200],
    ['docManager', 'GET', '/documentation/cases/:case/documents/download-all', 200],
    ['admin', 'GET', '/roles', 200],
    ['salesManager', 'GET', '/leads', 200],
    ['salesExec', 'GET', '/leads', 200],
  ];

  const DOC_AND_PROCESS: [string, string][] = [['GET', '/process/cases'], ['GET', '/documentation/cases']];

  const DENIED: Row[] = [
    ['manager', 'GET', '/documentation/cases/:case', 403],
    ['manager', 'GET', '/documentation/files/:file/content', 403],
    ['manager', 'GET', '/documentation/cases/:case/documents/download-all', 403],
    ['manager', 'GET', '/roles', 403],
    ['manager', 'GET', '/process/cases/:foreignCase', 404],
    ['exec', 'POST', '/process/cases/:pending/accept', 403],
    ['exec', 'POST', '/process/cases/:pending/assign', 403, { assigneeUserId: ':exec' }],
    ['exec', 'POST', '/process/cases/:pending/complete', 403],
    ['exec', 'GET', '/process/cases/:case', 404],
    ['exec', 'GET', '/process/files/:file/content', 404],
    ['exec', 'GET', '/process/cases/:case/documents/download-all', 404],
    ['docManager', 'GET', '/process/cases/:case/documents/download-all', 403],
    ['foreignManager', 'GET', '/process/files/:file/content', 404],
    ['docManager', 'GET', '/process/files/:file/content', 403],
    ['exec', 'GET', '/process/components/:theirs', 404],
    ['docManager', 'GET', '/process/cases', 403],
    ...['salesManager', 'salesExec'].flatMap(who => DOC_AND_PROCESS.map(([m, p]): Row => [who, m, p, 403])),
    ...ALLOWED.filter(([who]) => who !== 'salesExec').map(([, m, p, , body]): Row => ['noRole', m, p, 403, body]), // salesExec repeats /leads
  ];

  // Denied first, so the writes are refused while the case is still pending.
  it.each([...DENIED, ...ALLOWED])('%s %s %s -> %i', async (...[who, method, path, status, body]: Row) => { // rest args: a named 5th param would receive done
    expect((await call(who, method, path, body)).status).toBe(status);
  });

  it('Process Manager sees the queue, and the case with its required document and file', async () => {
    const queue = await call('manager', 'GET', '/process/cases');
    expect(queue.json.data.cases.map((c: { id: string }) => c.id)).toContain(ids.case);

    const { data } = (await call('manager', 'GET', '/process/cases/:case')).json;
    expect(data.documents).toEqual([expect.objectContaining({ id: ids.requirement, name: 'PAN card' })]);
    expect(data.uploadedDocuments).toEqual([
      expect.objectContaining({ id: ids.file, requirementId: ids.requirement, originalFilename: 'pan.pdf' }),
    ]);
  });

  it('Process Executive sees only their own component', async () => {
    const { data } = (await call('exec', 'GET', '/process/components/mine')).json;
    expect(data.map((c: { selectionId: string }) => c.selectionId)).toEqual([ids.mine]);
  });

  it('a second role adds its department, and removing it takes only that access away', async () => {
    const statuses = async () => Promise.all(
      ['/process/cases', '/leads', '/documentation/cases'].map(async p => (await call('multi', 'GET', p)).status),
    );
    const { tenantId } = await prisma.user.findUniqueOrThrow({ where: { id: ids.multi } });
    ids.salesRole = (await prisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId, name: 'Sales Executive' } } })).id;

    expect(await statuses()).toEqual([200, 403, 403]);
    expect((await call('admin', 'POST', '/roles/:salesRole/users', { userId: ':multi' })).status).toBe(201);
    expect(await statuses()).toEqual([200, 200, 403]);
    expect((await call('admin', 'DELETE', '/roles/:salesRole/users/:multi')).status).toBe(204);
    expect(await statuses()).toEqual([200, 403, 403]);
  });
});
