/**
 * GET|HEAD /documentation/files/:id/content — authenticated R2 streaming (HTTP integration).
 *
 * Replaces the presigned-GET view URL. Asserts the whole contract: authN, the queue-union ACL,
 * cross-tenant isolation, the Range syntax gate, storage-error mapping, serve-time Content-Type /
 * Content-Disposition, cache headers, stream teardown, audit dedupe, and that a Range storm
 * cannot 429 a legitimate viewer.
 */

import 'dotenv/config';
import { describe, it, beforeAll, afterAll, beforeEach, expect } from '@jest/globals';
import { unzipSync } from 'fflate';
import { PrismaClient, Prisma, UserStatus, ScopeType, DocCaseStatus, ProcessHandoffState } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { Readable } from 'stream';
import express, { Request, Response, NextFunction } from 'express';

// The real limiter stays the default (300 an hour, counted in the database); individual tests override it
// with mockImplementationOnce to make its latency or verdict observable.
jest.mock('../../src/services/auth/RateLimitService', () => {
  const actual = jest.requireActual('../../src/services/auth/RateLimitService');
  return { ...actual, checkDocumentContentAttempts: jest.fn(actual.checkDocumentContentAttempts) };
});

import * as RateLimit from '../../src/services/auth/RateLimitService';
import { DocumentService } from '../../src/services/document.service';
import { RateLimitExceededError } from '../../src/types/exceptions';
import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { createProcessRouter } from '../../src/routes/process.router';
import { AppException } from '../../src/types/exceptions';
import { storageService } from '../../src/services/storage.service';
import { __resetGrantWindow } from '../../src/routes/document-content.helper';
import { DOCUMENT_POLICY } from '../../src/domain/document-upload';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';

let server: http.Server;
let baseUrl: string;
const trackedTenants: string[] = [];

function uid() { return crypto.randomUUID(); }

const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
function testIp(): string {
  const n = ipSeq.n++ % 65536;
  return `10.${(n >> 8) & 0xff}.${n & 0xff}.1`;
}

// ── R2 stand-in. Bytes per storageKey; getObject honours a single byte range the way R2 does,
//    including throwing InvalidRange for an unsatisfiable one. Call log lets us assert the gate.
const store = new Map<string, Buffer>();
let getObjectCalls: Array<{ key: string; range?: string }> = [];
let headObjectCalls: string[] = [];
let forceError: { name?: string; httpStatusCode?: number } | null = null;

function parseRange(range: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) return null;
  if (m[1] === '') {                                   // suffix: last N bytes
    const n = Number(m[2]);
    if (n === 0) return null;
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || start > end) return null;       // unsatisfiable
  return { start, end };
}

beforeAll(async () => {
  jest.spyOn(storageService, 'getObject').mockImplementation(async (key: string, range?: string) => {
    getObjectCalls.push({ key, range });
    if (forceError) {
      const e = new Error('forced') as Error & { name: string; $metadata?: { httpStatusCode?: number } };
      e.name = forceError.name ?? 'Error';
      if (forceError.httpStatusCode) e.$metadata = { httpStatusCode: forceError.httpStatusCode };
      throw e;
    }
    const buf = store.get(key);
    if (!buf) {
      const e = new Error('no such key') as Error & { name: string };
      e.name = 'NoSuchKey';
      throw e;
    }
    if (range) {
      const r = parseRange(range, buf.length);
      if (!r) {
        const e = new Error('bad range') as Error & { name: string };
        e.name = 'InvalidRange';
        throw e;
      }
      const slice = buf.subarray(r.start, r.end + 1);
      return {
        body: Readable.from(slice), contentLength: slice.length,
        contentRange: `bytes ${r.start}-${r.end}/${buf.length}`,
        contentType: 'application/pdf', etag: '"etag-1"',
      };
    }
    return {
      body: Readable.from(buf), contentLength: buf.length,
      contentRange: undefined, contentType: 'application/pdf', etag: '"etag-1"',
    };
  });

  jest.spyOn(storageService, 'headObject').mockImplementation(async (key: string) => {
    headObjectCalls.push(key);
    const buf = store.get(key);
    return buf
      ? { exists: true, contentLength: buf.length, contentType: 'application/pdf', etag: '"etag-1"' }
      : { exists: false };
  });

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/documentation', createDocumentationRouter(prisma));
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });
  server = http.createServer(app);
  await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>(res => server.close(() => res()));
  for (const tenantId of trackedTenants) {
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 60_000);

const realLimiter = jest.requireActual('../../src/services/auth/RateLimitService').checkDocumentContentAttempts;
beforeEach(() => {
  getObjectCalls = []; headObjectCalls = []; forceError = null;
  __resetGrantWindow();
  // Drop any queued mockImplementationOnce left by a previous test (a test whose code path never made
  // the expected call would otherwise leak its queued behaviour into the next test), then restore the
  // standing implementations.
  const limiter = RateLimit.checkDocumentContentAttempts as jest.Mock;
  limiter.mockReset(); limiter.mockImplementation(realLimiter);
  const getObj = storageService.getObject as unknown as jest.Mock;
  const standing = getObj.getMockImplementation();
  if (standing) { getObj.mockReset(); getObj.mockImplementation(standing); }
});

const pw = bcryptjs.hashSync('Password1!', 4);

async function makeSession(userId: string, tenantId: string, status: 'ACTIVE' | 'REVOKED' = 'ACTIVE'): Promise<string> {
  const sessionId = uid();
  await prisma.session.create({
    data: {
      id: sessionId, userId, tenantId, status,
      expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1',
      refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    },
  });
  return jwt.sign({ sessionId, userId, tenantId }, JWT_SECRET, { expiresIn: '1h' });
}

async function permId(slug: string): Promise<string> {
  const p = await prisma.permission.findFirst({ where: { slug } });
  if (!p) throw new Error(`Permission '${slug}' not seeded.`);
  return p.id;
}

async function mkUser(tenantId: string, slugs: string[]) {
  const role = await prisma.role.create({ data: { tenantId, name: `Role-${uid().slice(0, 8)}` } });
  for (const slug of slugs) {
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId(slug) } });
  }
  const user = await prisma.user.create({
    data: { id: uid(), tenantId, email: `u-${uid()}@test.invalid`, password: pw, status: UserStatus.ACTIVE },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  return { user, token: await makeSession(user.id, tenantId) };
}

async function mkCase(
  tenantId: string, createdBy: string,
  o: { ownerId?: string; assignedTo?: string } = {},
  doc: { name?: string; mime?: string; bytes?: Buffer; registerBytes?: boolean } = {},
) {
  const lead = await prisma.lead.create({
    data: { tenantId, firstName: 'L', lastName: uid().slice(0, 6), ownerId: o.ownerId ?? null },
  });
  const c = await prisma.docCase.create({
    data: { tenantId, leadId: lead.id, createdBy, assignedTo: o.assignedTo ?? null },
    select: { id: true },
  });
  const bytes = doc.bytes ?? Buffer.from('%PDF-1.7 hello world');
  const storageKey = `k/${uid()}`;
  if (doc.registerBytes !== false) store.set(storageKey, bytes);
  const d = await prisma.document.create({
    data: {
      tenantId, caseId: c.id, category: 'GENERAL',
      name: doc.name ?? 'PAN Card', originalFilename: doc.name ?? 'statement.pdf',
      storageKey, mimeType: doc.mime ?? 'application/pdf', sizeBytes: bytes.length,
      sourceChannel: 'FIRM_UPLOAD', uploadedByParty: 'FIRM',
    },
    select: { id: true },
  });
  return { caseId: c.id, docId: d.id, bytes, storageKey };
}

async function mkTenant(label: string) {
  const tenantId = uid();
  trackedTenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `${label}-${tenantId.slice(0, 8)}` } });
  return tenantId;
}

type Res = { status: number; headers: Headers; buf: Buffer; text: string };

async function req(method: 'GET' | 'HEAD', docId: string, token?: string, headers: Record<string, string> = {}, base = 'documentation'): Promise<Res> {
  const res = await fetch(`${baseUrl}/api/v1/${base}/files/${docId}/content`, {
    method,
    headers: { 'X-Forwarded-For': testIp(), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8') };
}

describe('document content endpoint', () => {
  describe('authentication and authorization', () => {
    it('401 without a token (GET and HEAD)', async () => {
      const t = await mkTenant('c-anon');
      const owner = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, owner.user.id, { assignedTo: owner.user.id });
      expect((await req('GET', docId)).status).toBe(401);
      expect((await req('HEAD', docId)).status).toBe(401);
    });

    it('403 for a staff token lacking doc:view', async () => {
      const t = await mkTenant('c-403');
      const owner = await mkUser(t, ['doc:view']);
      const nope = await mkUser(t, ['doc:preset:view']);
      const { docId } = await mkCase(t, owner.user.id, { assignedTo: owner.user.id });
      expect((await req('GET', docId, nope.token)).status).toBe(403);
    });

    it('401 for a revoked session', async () => {
      const t = await mkTenant('c-revoked');
      const owner = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, owner.user.id, { assignedTo: owner.user.id });
      const dead = await makeSession(owner.user.id, t, 'REVOKED');
      expect((await req('GET', docId, dead)).status).toBe(401);
    });

    it('404 for an out-of-scope document (GET and HEAD)', async () => {
      const t = await mkTenant('c-scope');
      const me = await mkUser(t, ['doc:view']);
      const other = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, other.user.id, { assignedTo: other.user.id, ownerId: other.user.id });
      expect((await req('GET', docId, me.token)).status).toBe(404);
      expect((await req('HEAD', docId, me.token)).status).toBe(404);
    });

    it('200 for assigned / lead-owned, and for a doc:case:view-all holder', async () => {
      const t = await mkTenant('c-ok');
      const me = await mkUser(t, ['doc:view']);
      const other = await mkUser(t, ['doc:view']);
      const viewAll = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      const assigned = await mkCase(t, other.user.id, { assignedTo: me.user.id });
      const owned = await mkCase(t, other.user.id, { ownerId: me.user.id });
      const foreign = await mkCase(t, other.user.id, { assignedTo: other.user.id, ownerId: other.user.id });
      expect((await req('GET', assigned.docId, me.token)).status).toBe(200);
      expect((await req('GET', owned.docId, me.token)).status).toBe(200);
      expect((await req('GET', foreign.docId, viewAll.token)).status).toBe(200);
    });

    it('404 for another tenant\'s document id (cross-tenant IDOR)', async () => {
      const tA = await mkTenant('c-xa');
      const tB = await mkTenant('c-xb');
      const a = await mkUser(tA, ['doc:view', 'doc:case:view-all']);
      const bOwner = await mkUser(tB, ['doc:view']);
      const victim = await mkCase(tB, bOwner.user.id, { assignedTo: bOwner.user.id });
      expect((await req('GET', victim.docId, a.token)).status).toBe(404);
    });

    it('400 for a malformed document id', async () => {
      const t = await mkTenant('c-uuid');
      const me = await mkUser(t, ['doc:view']);
      const res = await fetch(`${baseUrl}/api/v1/documentation/files/..%2F..%2Fetc/content`, {
        headers: { Authorization: `Bearer ${me.token}`, 'X-Forwarded-For': testIp() },
      });
      expect([400, 404]).toContain(res.status);
      expect(getObjectCalls).toHaveLength(0); // no key ever reached storage
    });
  });

  describe('Process: GET|HEAD /process/files/:id/content', () => {
    const MANAGER = ['process:view', 'process:case:view-all', 'process:assignable'];
    const HANDED: Prisma.DocCaseUpdateInput = { status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.ACCEPTED, transferredAt: new Date() };
    const preq = (method: 'GET' | 'HEAD', docId: string, token?: string) => req(method, docId, token, {}, 'process');

    async function handed(label: string, over: Prisma.DocCaseUpdateInput = {}, doc: Parameters<typeof mkCase>[3] = {}) {
      const t = await mkTenant(label);
      const manager = await mkUser(t, MANAGER);
      const c = await mkCase(t, manager.user.id, {}, doc);
      await prisma.docCase.update({ where: { id: c.caseId }, data: { ...HANDED, ...over } });
      return { t, manager, ...c };
    }

    it('a Process Manager without doc:view gets the stored bytes and the original name', async () => {
      const { t, manager, docId, bytes } = await handed('p-ok', {}, { name: 'आरसी बुक.pdf' });
      const r = await preq('GET', docId, manager.token);
      expect(r.status).toBe(200);
      expect(r.buf.equals(bytes)).toBe(true);
      expect(r.headers.get('content-disposition')).toContain(`inline; filename="`);
      expect(decodeURIComponent(r.headers.get('content-disposition')!.split("UTF-8''")[1])).toBe('आरसी बुक.pdf');
      expect((await preq('HEAD', docId, manager.token)).status).toBe(200);
      expect((await req('GET', docId, manager.token)).status).toBe(403); // Documentation's own route stays closed
      expect(await prisma.auditLog.count({ where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED', actorUserId: manager.user.id } })).toBe(1);
    });

    it('every accepted type is served whole; what a browser cannot show is an attachment', async () => {
      for (const mime of DOCUMENT_POLICY.ALLOWED_CONTENT_TYPES) {
        const { manager, docId, bytes } = await handed('p-type', {}, { mime, bytes: crypto.randomBytes(300) });
        const r = await preq('GET', docId, manager.token);
        const shown = ['application/pdf', 'image/jpeg', 'image/png'].includes(mime);
        expect({ mime, status: r.status, whole: r.buf.equals(bytes), as: r.headers.get('content-disposition')!.split(';')[0] })
          .toEqual({ mime, status: 200, whole: true, as: shown ? 'inline' : 'attachment' });
      }
    });

    it('401 signed out; 403 without process:view, even for a Documentation user', async () => {
      const { t, docId } = await handed('p-perm');
      const doc = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      expect((await preq('GET', docId)).status).toBe(401);
      expect((await preq('GET', docId, doc.token)).status).toBe(403);
      expect((await preq('HEAD', docId, doc.token)).status).toBe(403);
      expect(getObjectCalls).toHaveLength(0);
    });

    it('without view-all: only files of a case assigned to them in Process', async () => {
      const { t, docId, caseId } = await handed('p-own');
      const mine = await mkUser(t, ['process:view', 'process:assignable']);
      expect((await preq('GET', docId, mine.token)).status).toBe(404);
      await prisma.docCase.update({ where: { id: caseId }, data: { processAssignedTo: mine.user.id } });
      expect((await preq('GET', docId, mine.token)).status).toBe(200);
    });

    describe('a component assignee without view-all', () => {
      /** The file fulfils a requirement of component A, which is assigned to `exec`. */
      async function component(label: string) {
        const h = await handed(label);
        const { t: tenantId, caseId, docId, manager } = h;
        const exec = await mkUser(tenantId, ['process:view', 'process:assignable']);
        const caseType = await prisma.caseType.create({ data: { tenantId, key: `ct-${uid().slice(0, 8)}`, name: 'Policy', status: 'ACTIVE' } });
        const comp = await prisma.caseTypeComponent.create({ data: { tenantId, caseTypeId: caseType.id, name: 'Comp A', displayOrder: 0 } });
        const policy = await prisma.docCasePolicyAssignment.create({ data: { tenantId, caseId, caseTypeId: caseType.id, createdBy: manager.user.id } });
        const sel = await prisma.docCasePolicyComponent.create({ data: { tenantId, caseId, policyAssignmentId: policy.id, componentId: comp.id, displayOrder: 0, assignedTo: exec.user.id } });
        const requirement = await prisma.docCaseDocument.create({ data: { tenantId, caseId, name: 'Light bill' } });
        const source = await prisma.docCaseDocumentComponentSource.create({ data: { tenantId, caseId, documentId: requirement.id, policyAssignmentId: policy.id, policyComponentId: sel.id, componentId: comp.id } });
        await prisma.document.update({ where: { id: docId }, data: { requirementId: requirement.id } });
        return { ...h, exec, selId: sel.id, policyId: policy.id, requirementId: requirement.id, sourceId: source.id };
      }

      it('opens the files of that component, also after the case is completed', async () => {
        const c = await component('pc-ok');
        const r = await preq('GET', c.docId, c.exec.token);
        expect(r.status).toBe(200);
        expect(r.buf.equals(c.bytes)).toBe(true);
        expect((await preq('HEAD', c.docId, c.exec.token)).status).toBe(200);
        await prisma.docCase.update({ where: { id: c.caseId }, data: { processHandoffState: ProcessHandoffState.COMPLETED } });
        expect((await preq('GET', c.docId, c.exec.token)).status).toBe(200);
      });

      it('404 for the rest of the case: a general file, another component\'s file, the case ZIP', async () => {
        const c = await component('pc-rest');
        const row = await prisma.document.findUniqueOrThrow({ where: { id: c.docId } });
        const other = await prisma.docCaseDocument.create({ data: { tenantId: c.t, caseId: c.caseId, name: 'Not theirs' } });
        for (const requirementId of [null, other.id]) {
          const d = await prisma.document.create({ data: { ...row, id: uid(), requirementId } });
          expect((await preq('GET', d.id, c.exec.token)).status).toBe(404);
          expect((await preq('GET', d.id, c.manager.token)).status).toBe(200);
        }
        const zip = await fetch(`${baseUrl}/api/v1/process/cases/${c.caseId}/documents/download-all`, { headers: { Authorization: `Bearer ${c.exec.token}` } });
        expect(zip.status).toBe(404);
      });

      it.each<[string, (c: Awaited<ReturnType<typeof component>>) => Promise<unknown>]>([
        ['the component is reassigned', c => prisma.docCasePolicyComponent.update({ where: { id: c.selId }, data: { assignedTo: c.manager.user.id } })],
        ['the component is removed', c => prisma.docCasePolicyComponent.update({ where: { id: c.selId }, data: { deletedAt: new Date() } })],
        ['the policy is removed', c => prisma.docCasePolicyAssignment.update({ where: { id: c.policyId }, data: { deletedAt: new Date() } })],
        ['the requirement is unlinked', c => prisma.docCaseDocumentComponentSource.update({ where: { id: c.sourceId }, data: { deletedAt: new Date() } })],
        ['the requirement is deleted', c => prisma.docCaseDocument.update({ where: { id: c.requirementId }, data: { deletedAt: new Date() } })],
        ['the file is replaced', c => prisma.document.update({ where: { id: c.docId }, data: { isActive: false } })],
        ['the case goes back to Documentation', c => prisma.docCase.update({ where: { id: c.caseId }, data: { status: DocCaseStatus.RETURNED_TO_DOCUMENTATION } })],
        ['the case is deleted', c => prisma.docCase.update({ where: { id: c.caseId }, data: { deletedAt: new Date() } })],
        ['their role can no longer be given Process work', async c => prisma.rolePermission.deleteMany({ where: { roleId: (await prisma.userRole.findFirstOrThrow({ where: { userId: c.exec.user.id } })).roleId, permissionId: await permId('process:assignable') } })],
      ])('404 as soon as %s', async (_what, change) => {
        const c = await component('pc-lost');
        expect((await preq('GET', c.docId, c.exec.token)).status).toBe(200);
        await change(c);
        expect((await preq('GET', c.docId, c.exec.token)).status).toBe(404);
      });
    });

    it('404 for a case never handed to Process, a deleted case, a replaced file and another tenant', async () => {
      const never = await handed('p-never', { status: DocCaseStatus.ACTIVE, processHandoffState: ProcessHandoffState.NONE, transferredAt: null });
      const deleted = await handed('p-del', { deletedAt: new Date() });
      const replaced = await handed('p-old');
      await prisma.document.update({ where: { id: replaced.docId }, data: { isActive: false } });
      for (const x of [never, deleted, replaced]) expect((await preq('GET', x.docId, x.manager.token)).status).toBe(404);
      expect((await preq('GET', (await handed('p-xa')).docId, never.manager.token)).status).toBe(404);
      expect((await preq('GET', 'nope', never.manager.token)).status).toBe(400);
      expect(getObjectCalls).toHaveLength(0);
    });

    it('404 when the stored object is gone, 503 when storage is down', async () => {
      const gone = await handed('p-gone', {}, { registerBytes: false });
      expect((await preq('GET', gone.docId, gone.manager.token)).status).toBe(404);
      const down = await handed('p-down');
      forceError = { name: 'InternalError', httpStatusCode: 500 };
      expect((await preq('GET', down.docId, down.manager.token)).status).toBe(503);
    });

    describe('Download all: GET /process/cases/:id/documents/download-all', () => {
      const zip = async (caseId: string, token?: string) => {
        const r = await fetch(`${baseUrl}/api/v1/process/cases/${caseId}/documents/download-all`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
      };

      it('a Process Manager gets exactly the files the case lists, under a Hindi company name', async () => {
        const { t, manager, caseId, docId, bytes } = await handed('z-ok', {}, { name: 'बिजली बिल.pdf' });
        await prisma.lead.updateMany({ where: { tenantId: t }, data: { company: 'सूर्य ऊर्जा' } });
        const row = await prisma.document.findUniqueOrThrow({ where: { id: docId } });
        await prisma.document.create({ data: { ...row, id: uid(), originalFilename: 'replaced.pdf', isActive: false } });
        const r = await zip(caseId, manager.token);
        expect(r.status).toBe(200);
        expect(r.headers.get('cache-control')).toBe('private, no-store');
        expect(decodeURIComponent(r.headers.get('content-disposition')!.split("UTF-8''")[1])).toBe('सूर्य ऊर्जा-documents.zip');
        const files = unzipSync(new Uint8Array(r.buf));
        expect(Object.keys(files)).toEqual(['सूर्य ऊर्जा/बिजली बिल.pdf']);
        expect(Buffer.from(files['सूर्य ऊर्जा/बिजली बिल.pdf']).equals(bytes)).toBe(true);
      });

      it('401 signed out, 403 without process:view, 404 out of scope, 409 with nothing stored', async () => {
        const { t, manager, caseId, docId } = await handed('z-perm');
        const doc = await mkUser(t, ['doc:view', 'doc:case:view-all']);
        const exec = await mkUser(t, ['process:view', 'process:assignable']);
        const never = await handed('z-never', { status: DocCaseStatus.ACTIVE, processHandoffState: ProcessHandoffState.NONE, transferredAt: null });
        expect((await zip(caseId)).status).toBe(401);
        expect((await zip(caseId, doc.token)).status).toBe(403);
        expect((await zip(caseId, exec.token)).status).toBe(404);
        expect((await zip(caseId, never.manager.token)).status).toBe(404);
        expect((await zip(never.caseId, never.manager.token)).status).toBe(404);
        expect((await zip('nope', manager.token)).status).toBe(400);
        await prisma.docCase.update({ where: { id: caseId }, data: { processAssignedTo: exec.user.id } });
        expect((await zip(caseId, exec.token)).status).toBe(200);
        await prisma.document.update({ where: { id: docId }, data: { isActive: false } });
        expect((await zip(caseId, manager.token)).status).toBe(409);
      });

      it('a file missing from storage is named in the ZIP and does not cost the others', async () => {
        const { manager, caseId, docId, bytes } = await handed('z-gone');
        const row = await prisma.document.findUniqueOrThrow({ where: { id: docId } });
        await prisma.document.create({ data: { ...row, id: uid(), originalFilename: 'gone.pdf', storageKey: `k/${uid()}`, createdAt: new Date(0) } });
        const r = await zip(caseId, manager.token);
        expect(r.status).toBe(200);
        const files = unzipSync(new Uint8Array(r.buf));
        expect(Object.entries(files).filter(([n]) => n.endsWith('.pdf')).map(([, b]) => Buffer.from(b).equals(bytes))).toEqual([true]);
        const note = Object.keys(files).find(n => n.endsWith('/Missing files.txt'))!;
        expect(Buffer.from(files[note]).toString()).toContain('gone.pdf');
      });

      it('storage down: a plain 503, not an error dressed as a ZIP', async () => {
        const { manager, caseId } = await handed('z-down');
        forceError = { name: 'InternalError', httpStatusCode: 500 };
        const r = await zip(caseId, manager.token);
        expect(r.status).toBe(503);
        expect(r.headers.get('content-type')).toContain('application/json');
        expect(r.headers.get('content-disposition')).toBeNull();
      });
    });
  });

  describe('body, headers and Range', () => {
    it('200 streams the full body with Content-Length and no-store', async () => {
      const t = await mkTenant('c-full');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const r = await req('GET', docId, me.token);
      expect(r.status).toBe(200);
      expect(r.buf.equals(bytes)).toBe(true);
      expect(r.headers.get('content-length')).toBe(String(bytes.length));
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      expect(r.headers.get('accept-ranges')).toBe('bytes');
      expect(r.headers.get('etag')).toBe('"etag-1"');
      expect(r.headers.get('content-range')).toBeNull();
      expect(getObjectCalls[0].range).toBeUndefined();
    });

    it('206 for a single valid range, with the right Content-Range and slice', async () => {
      const t = await mkTenant('c-206');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const r = await req('GET', docId, me.token, { Range: 'bytes=0-3' });
      expect(r.status).toBe(206);
      expect(r.headers.get('content-range')).toBe(`bytes 0-3/${bytes.length}`);
      expect(r.headers.get('content-length')).toBe('4');
      expect(r.buf.equals(bytes.subarray(0, 4))).toBe(true);
    });

    it('forwards a suffix and an open-ended range verbatim', async () => {
      const t = await mkTenant('c-suffix');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      expect((await req('GET', docId, me.token, { Range: 'bytes=-5' })).status).toBe(206);
      expect(getObjectCalls.at(-1)!.range).toBe('bytes=-5');
      expect((await req('GET', docId, me.token, { Range: 'bytes=2-' })).status).toBe(206);
      expect(getObjectCalls.at(-1)!.range).toBe('bytes=2-');
    });

    it('416 with a wildcard Content-Range for an unsatisfiable range', async () => {
      const t = await mkTenant('c-416');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const r = await req('GET', docId, me.token, { Range: `bytes=${bytes.length + 50}-` });
      expect(r.status).toBe(416);
      expect(r.headers.get('content-range')).toBe(`bytes */${bytes.length}`);
      expect(r.headers.get('accept-ranges')).toBe('bytes');
      // Regression guard: the 416 branch bypasses setServeHeaders, so Cache-Control has to be set
      // explicitly. It shipped without this and prod answered the framework default
      // (public, max-age=0, must-revalidate) while Content-Range disclosed the object size.
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      expect(r.headers.get('content-type')).toBeNull();        // no body -> no type
      expect(r.headers.get('content-disposition')).toBeNull(); // no body -> no filename
    });

    it('sets private, no-store on EVERY response path that carries document metadata', async () => {
      const t = await mkTenant('c-nostore');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const paths: Array<[string, Res]> = [
        ['200 full', await req('GET', docId, me.token)],
        ['206 ranged', await req('GET', docId, me.token, { Range: 'bytes=0-3' })],
        ['416 unsatisfiable', await req('GET', docId, me.token, { Range: `bytes=${bytes.length + 50}-` })],
        ['200 head', await req('HEAD', docId, me.token)],
      ];
      for (const [label, r] of paths) {
        expect({ label, cc: r.headers.get('cache-control') }).toEqual({ label, cc: 'private, no-store' });
      }
    });

    it('STRIPS multi-range, malformed and foreign-unit Range headers -> 200 full body', async () => {
      const t = await mkTenant('c-gate');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      // NB: a TRAILING space ('bytes=0-3 ') cannot be tested here — Node's HTTP parser strips
      // optional surrounding whitespace from field values (RFC 9110 §5.5), so the gate would
      // correctly see a well-formed 'bytes=0-3'. Whitespace handling is unit-tested directly
      // in tests/unit/document-content-helper.test.ts. Internal space DOES survive the wire.
      for (const bad of ['bytes=0-3,8-11', 'bytes=abc', 'bytes=', 'items=0-9', 'bytes =0-3', 'bytes=1-2-3']) {
        const r = await req('GET', docId, me.token, { Range: bad });
        expect({ bad, status: r.status }).toEqual({ bad, status: 200 });
        expect({ bad, range: getObjectCalls.at(-1)!.range }).toEqual({ bad, range: undefined });
        expect(r.buf.equals(bytes)).toBe(true);
      }
    });
  });

  describe('serve-time Content-Type and Content-Disposition', () => {
    it('inline only for pdf/jpeg/png', async () => {
      const t = await mkTenant('c-inline');
      const me = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      for (const mime of ['application/pdf', 'image/jpeg', 'image/png']) {
        const { docId } = await mkCase(t, me.user.id, {}, { mime });
        const r = await req('GET', docId, me.token);
        expect({ mime, cd: r.headers.get('content-disposition')!.split(';')[0] }).toEqual({ mime, cd: 'inline' });
        expect(r.headers.get('content-type')).toBe(mime);
      }
    });

    it('forces attachment for Office and ZIP types', async () => {
      const t = await mkTenant('c-attach');
      const me = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      const types = [
        'application/msword', 'application/vnd.ms-excel', 'application/zip',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ];
      for (const mime of types) {
        const { docId } = await mkCase(t, me.user.id, {}, { mime });
        const r = await req('GET', docId, me.token);
        expect({ mime, cd: r.headers.get('content-disposition')!.split(';')[0] }).toEqual({ mime, cd: 'attachment' });
      }
    });

    it('never echoes an unrecognised stored MIME, and never renders html/svg inline', async () => {
      const t = await mkTenant('c-mime');
      const me = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      for (const mime of ['text/html', 'image/svg+xml', 'application/x-evil']) {
        const { docId } = await mkCase(t, me.user.id, {}, { mime });
        const r = await req('GET', docId, me.token);
        expect({ mime, ct: r.headers.get('content-type') }).toEqual({ mime, ct: 'application/octet-stream' });
        expect(r.headers.get('content-disposition')!.startsWith('attachment')).toBe(true);
      }
    });

    it('strips CR/LF and quotes from the filename (header injection)', async () => {
      const t = await mkTenant('c-crlf');
      const me = await mkUser(t, ['doc:view', 'doc:case:view-all']);
      const evil = 'a"b\r\nX-Injected: 1\r\n.pdf';
      const { docId } = await mkCase(t, me.user.id, {}, { name: evil });
      const r = await req('GET', docId, me.token);
      expect(r.status).toBe(200);
      expect(r.headers.get('x-injected')).toBeNull();
      const cd = r.headers.get('content-disposition')!;
      expect(cd).not.toMatch(/[\r\n]/);
      expect(cd.match(/"/g)!).toHaveLength(2); // only the quoted-string delimiters
    });
  });

  describe('storage error mapping', () => {
    it('404 when the R2 object is absent', async () => {
      const t = await mkTenant('c-missing');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id }, { registerBytes: false });
      expect((await req('GET', docId, me.token)).status).toBe(404);
      expect((await req('HEAD', docId, me.token)).status).toBe(404);
    });

    it('503 for a generic storage error - never 416, never 404', async () => {
      const t = await mkTenant('c-503');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      forceError = { name: 'InternalError', httpStatusCode: 500 };
      const r = await req('GET', docId, me.token);
      expect(r.status).toBe(503);
      expect(r.text).not.toMatch(/storageKey|k\//); // no key leakage
    });
  });

  describe('HEAD', () => {
    it('returns headers with no body and never calls getObject', async () => {
      const t = await mkTenant('c-head');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const r = await req('HEAD', docId, me.token);
      expect(r.status).toBe(200);
      expect(r.buf).toHaveLength(0);
      expect(r.headers.get('content-length')).toBe(String(bytes.length));
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      expect(getObjectCalls).toHaveLength(0);
      expect(headObjectCalls).toHaveLength(1);
    });

    it('ignores a Range header: no 206, no Content-Range', async () => {
      const t = await mkTenant('c-headrange');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const r = await req('HEAD', docId, me.token, { Range: 'bytes=0-3' });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-range')).toBeNull();
    });
  });

  describe('rate limiting and audit dedupe', () => {
    it('a Range storm over one document does not 429 and yields one grant row', async () => {
      const t = await mkTenant('c-storm');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });

      await req('HEAD', docId, me.token);
      const statuses: number[] = [];
      for (let i = 0; i < 40; i++) {
        statuses.push((await req('GET', docId, me.token, { Range: `bytes=${i % 8}-${(i % 8) + 1}` })).status);
      }
      expect(statuses.every(s => s === 206)).toBe(true);
      expect(statuses).not.toContain(429);

      const grants = await prisma.auditLog.count({
        where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED' },
      });
      expect(grants).toBe(1); // HEAD + 40 ranged GETs share one window
    }, 60_000);

    it('denials are audited and never deduped', async () => {
      const t = await mkTenant('c-deny');
      const me = await mkUser(t, ['doc:view']);
      const other = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, other.user.id, { assignedTo: other.user.id, ownerId: other.user.id });
      for (let i = 0; i < 3; i++) expect((await req('GET', docId, me.token)).status).toBe(404);
      const denials = await prisma.auditLog.count({
        where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_DENIED_SCOPE' },
      });
      expect(denials).toBe(3);
    });

    it('leaves the audit hash chain valid', async () => {
      const t = await mkTenant('c-chain');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      await req('GET', docId, me.token);
      const { AuditService } = await import('../../src/services/audit.service');
      const result = await new AuditService(prisma).verifyChain(t);
      expect(result.valid).toBe(true);
    });
  });

  describe('first-byte latency (document-open perf regression guards)', () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const timeToHeaders = async (docId: string, token: string) => {
      const t0 = Date.now();
      const res = await fetch(`${baseUrl}/api/v1/documentation/files/${docId}/content`, {
        headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}` },
      });
      const ms = Date.now() - t0;
      const text = Buffer.from(await res.arrayBuffer()).toString('latin1');
      return { status: res.status, ms, text };
    };

    it('T1: the grant audit write does not delay the first byte', async () => {
      const t = await mkTenant('c-perf-audit');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const grants: string[] = [];
      const orig = DocumentService.prototype.auditContentRead;
      const spy = jest.spyOn(DocumentService.prototype, 'auditContentRead').mockImplementation(
        async function (this: DocumentService, ctx, id, outcome, meta) {
          if (outcome === 'GRANTED') { await sleep(1500); grants.push(id); return; }
          return orig.call(this, ctx, id, outcome, meta);
        });
      try {
        const r = await timeToHeaders(docId, me.token);
        expect(r.status).toBe(200);
        expect(r.ms).toBeLessThan(800);            // was >= 1500 while the audit sat before the headers
        for (let i = 0; i < 40 && !grants.length; i++) await sleep(100);
        expect(grants).toEqual([docId]);            // ...and the grant is still audited, exactly once
      } finally { spy.mockRestore(); }
    }, 30_000);

    it('T2: the rate limiter runs concurrently with the R2 read, not in front of it', async () => {
      const t = await mkTenant('c-perf-limit');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const base = (storageService.getObject as jest.Mock).getMockImplementation()!;
      (RateLimit.checkDocumentContentAttempts as jest.Mock).mockImplementationOnce(async () => { await sleep(700); });
      (storageService.getObject as jest.Mock).mockImplementationOnce(async (k: string, r?: string) => { await sleep(700); return base(k, r); });
      const r = await timeToHeaders(docId, me.token);
      expect(r.status).toBe(200);
      expect(r.ms).toBeLessThan(1150);             // serial = 700 + 700 = 1400+; overlapped ~= 700
    }, 30_000);

    it('T3: an over-limit open is still refused with 429, no bytes, and the R2 stream is released', async () => {
      const t = await mkTenant('c-perf-429');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const base = (storageService.getObject as jest.Mock).getMockImplementation()!;
      const destroyed: boolean[] = [];
      (RateLimit.checkDocumentContentAttempts as jest.Mock).mockImplementationOnce(async () => { await sleep(150); throw new RateLimitExceededError(); });
      (storageService.getObject as jest.Mock).mockImplementationOnce(async (k: string, r?: string) => {
        const o = await base(k, r); const d = o.body.destroy.bind(o.body);
        o.body.destroy = (e?: Error) => { destroyed.push(true); return d(e); };
        return o;
      });
      const callsBefore = (storageService.getObject as jest.Mock).mock.calls.length;
      const r = await timeToHeaders(docId, me.token);
      expect(r.status).toBe(429);
      expect(r.text).not.toContain('%PDF');         // no document bytes on a refusal
      const getObjectCalled = (storageService.getObject as jest.Mock).mock.calls.length > callsBefore;
      if (getObjectCalled) expect(destroyed).toEqual([true]);   // if R2 was opened, it was released
    }, 30_000);

    it('T5: aborting the first open cannot launder a later open out of the audit trail', async () => {
      // Attack: open, abort before headers (the server still consumes the 60 s grant window), then
      // re-open inside the window. If the grant audit were only fired once headers go out, the abort
      // skips it AND the re-open is deduped — bytes delivered, no GRANTED row. Must not happen.
      const t = await mkTenant('c-perf-launder');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const base = (storageService.getObject as jest.Mock).getMockImplementation()!;
      (storageService.getObject as jest.Mock).mockImplementationOnce(async (k: string, r?: string) => { await sleep(500); return base(k, r); });
      const ac = new AbortController();
      const first = fetch(`${baseUrl}/api/v1/documentation/files/${docId}/content`, {
        headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${me.token}` }, signal: ac.signal,
      }).catch(() => 'aborted');
      await sleep(150); ac.abort(); await first;
      await sleep(700);                                   // let the server finish the aborted request
      const second = await timeToHeaders(docId, me.token); // inside the same 60 s window
      expect(second.status).toBe(200);
      expect(Buffer.from(second.text, 'latin1').equals(bytes)).toBe(true);   // bytes WERE delivered
      let rows = 0;
      for (let i = 0; i < 40; i++) {
        rows = await prisma.auditLog.count({ where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED' } });
        if (rows) break; await sleep(100);
      }
      expect(rows).toBeGreaterThanOrEqual(1);              // ...so a GRANTED row MUST exist
    }, 30_000);

    it('T6: a 429 does not consume the window: the retry is limited again and nothing is delivered', async () => {
      const t = await mkTenant('c-bypass-429');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      const limiter = RateLimit.checkDocumentContentAttempts as jest.Mock;
      limiter.mockImplementationOnce(async () => { throw new RateLimitExceededError(); })
             .mockImplementationOnce(async () => { throw new RateLimitExceededError(); });
      const first = await timeToHeaders(docId, me.token);
      const retry = await timeToHeaders(docId, me.token);          // inside the same 60 s window
      expect(first.status).toBe(429);
      expect(retry.status).toBe(429);                               // was 200: the retry skipped the limiter
      expect(retry.text).not.toContain('%PDF');
      expect(await prisma.auditLog.count({ where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED' } })).toBe(0);
    }, 30_000);

    it('T7: a failed read does not consume the window: the successful retry is audited', async () => {
      const t = await mkTenant('c-bypass-503');
      const me = await mkUser(t, ['doc:view']);
      const { docId, bytes } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      forceError = { name: 'InternalError', httpStatusCode: 500 };
      expect((await timeToHeaders(docId, me.token)).status).toBe(503);
      forceError = null;
      const retry = await timeToHeaders(docId, me.token);          // inside the same 60 s window
      expect(retry.status).toBe(200);
      expect(Buffer.from(retry.text, 'latin1').equals(bytes)).toBe(true);
      let rows = 0;
      for (let i = 0; i < 40; i++) {
        rows = await prisma.auditLog.count({ where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED' } });
        if (rows) break; await sleep(100);
      }
      expect(rows).toBe(1);                                         // was 0: delivered but never audited
    }, 30_000);

    it('T4: the grant audit row is still written (now off the critical path)', async () => {
      const t = await mkTenant('c-perf-row');
      const me = await mkUser(t, ['doc:view']);
      const { docId } = await mkCase(t, me.user.id, { assignedTo: me.user.id });
      expect((await timeToHeaders(docId, me.token)).status).toBe(200);
      let rows = 0;
      for (let i = 0; i < 40; i++) {
        rows = await prisma.auditLog.count({ where: { tenantId: t, entityId: docId, eventType: 'DOCUMENT_CONTENT_GRANTED' } });
        if (rows) break; await sleep(100);
      }
      expect(rows).toBe(1);
    }, 30_000);
  });
});
