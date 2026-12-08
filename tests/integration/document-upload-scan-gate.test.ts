/**
 * The Documentation allowlist is scan-dependent: .doc / .xls (OLE2, VBA-capable) and .zip (an
 * opaque container application code never unpacks) are admitted ONLY while virus scanning is on.
 * pdf / jpg / png / docx / xlsx are admitted either way.
 *
 * Real Postgres + the real documentation and mandate routers; R2 is mocked so the presigned PUT
 * is simulated by writing the bytes the client would have sent. Covers: presign refusal with
 * scanning off, the mid-flight fail-safe (presign while on, confirm after it is switched off →
 * gate refuses AND drops the staged object), all eight types accepted with a clean scanner, and
 * the mandate path behaving identically in both modes.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, afterEach, expect, jest } from '@jest/globals';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';
import { Readable } from 'stream';
import { unzipSync } from 'fflate';
import { PrismaClient, ScopeType, UserStatus, DocCaseStatus } from '@prisma/client';

import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { createMandateRouter } from '../../src/routes/mandate.router';
import { storageService } from '../../src/services/storage.service';
import { virusScanService } from '../../src/services/virus-scan.service';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const DOCS = '/api/v1/documentation';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const body = (...magic: number[]) => Buffer.concat([Buffer.from(magic), crypto.randomBytes(512)]);

/** name, declared type, bytes with the right magic, and whether it needs scanning to be on. */
const FIXTURES: Array<{ file: string; ct: string; bytes: Buffer; scanGated: boolean }> = [
  { file: 'a.pdf',  ct: 'application/pdf', bytes: Buffer.concat([Buffer.from('%PDF-'), crypto.randomBytes(512)]), scanGated: false },
  { file: 'a.jpg',  ct: 'image/jpeg', bytes: body(0xff, 0xd8, 0xff, 0xe0), scanGated: false },
  { file: 'a.png',  ct: 'image/png',  bytes: body(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), scanGated: false },
  { file: 'a.docx', ct: DOCX, bytes: body(0x50, 0x4b, 0x03, 0x04), scanGated: false },
  { file: 'a.xlsx', ct: XLSX, bytes: body(0x50, 0x4b, 0x03, 0x04), scanGated: false },
  { file: 'a.doc',  ct: 'application/msword', bytes: body(...OLE2), scanGated: true },
  { file: 'a.xls',  ct: 'application/vnd.ms-excel', bytes: body(...OLE2), scanGated: true },
  { file: 'a.zip',  ct: 'application/zip', bytes: body(0x50, 0x4b, 0x03, 0x04), scanGated: true },
];

// ── R2 stand-in ─────────────────────────────────────────────────────────────
const objects = new Map<string, { body: Buffer; contentType: string }>();
let lastStagingKey = '';

let server: http.Server; let baseUrl: string;
let tenantId: string; let caseId: string; let token: string;
let userId: string; let roleId: string;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(DOCS, createDocumentationRouter(prisma));
  app.use('/api/v1', createMandateRouter(prisma));
  app.use((err: unknown, _rq: Request, rs: Response, _nx: NextFunction) => {
    if (err instanceof AppException) { rs.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    rs.status(500).json({ code: 'INTERNAL_ERROR', message: String(err) });
  });
  return app;
}

const post = (path: string, payload: unknown) =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });

async function presign(file: string, ct: string, size: number) {
  const r = await post(`${DOCS}/cases/${caseId}/files/upload-url`, { fileName: file, contentType: ct, fileSizeBytes: size });
  return { status: r.status, json: await r.json() as { data?: { uploadId: string }; message?: string } };
}
/** Stand in for the client's PUT to the presigned URL. */
function stage(bytes: Buffer, ct: string) { objects.set(lastStagingKey, { body: bytes, contentType: ct }); return lastStagingKey; }

async function confirm(uploadId: string, file: string) {
  const r = await post(`${DOCS}/cases/${caseId}/files/confirm-upload`, {
    uploadId, fileName: file, category: 'GENERAL', name: `Label ${file}`, sourceChannel: 'FIRM_UPLOAD',
  });
  return { status: r.status, json: await r.json() as { data?: { documentId: string }; message?: string } };
}

const scanOn = () => { process.env.VIRUS_SCAN_ENABLED = 'true'; };
const scanOff = () => { process.env.VIRUS_SCAN_ENABLED = 'false'; };

beforeAll(async () => {
  jest.spyOn(storageService, 'generateUploadUrl').mockImplementation(async (key: string) => {
    lastStagingKey = key;
    return { url: `https://r2.invalid/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 9e5) };
  });
  jest.spyOn(storageService, 'headObject').mockImplementation(async (key: string) => {
    const o = objects.get(key);
    return o ? { exists: true, contentLength: o.body.length, contentType: o.contentType } : { exists: false };
  });
  jest.spyOn(storageService, 'getObjectBytes').mockImplementation(async (key: string) => objects.get(key)!.body);
  jest.spyOn(storageService, 'getObjectStream').mockImplementation(async (key: string) => Readable.from(objects.get(key)!.body));
  jest.spyOn(storageService, 'copyObject').mockImplementation(async (src: string, dst: string) => { objects.set(dst, objects.get(src)!); });
  jest.spyOn(storageService, 'deleteObject').mockImplementation(async (key: string) => { objects.delete(key); });
  // A clean scanner: scanOrBypass() calls scan() only when VIRUS_SCAN_ENABLED === 'true'.
  jest.spyOn(virusScanService, 'scan').mockResolvedValue({ clean: true } as never);

  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: 'ScanGate Tenant' } });
  const user = await prisma.user.create({ data: { id: uid(), tenantId, email: `sg-${uid()}@test.invalid`, password: await bcryptjs.hash('x', 4), status: UserStatus.ACTIVE } });
  userId = user.id;
  const role = await prisma.role.create({ data: { tenantId, name: `SG-${uid().slice(0, 8)}` } });
  roleId = role.id;
  for (const slug of ['doc:upload', 'doc:view', 'doc:case:view-all', 'mandate:upload']) {
    const p = await prisma.permission.findFirst({ where: { slug } });
    if (p) await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
  }
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3.6e6), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  token = jwt.sign({ sessionId: sid, userId: user.id, tenantId }, JWT_SECRET, { expiresIn: '1h' });
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'Sg', lastName: 'Gate', company: 'ScanGate Co', email: `sg-${uid()}@test.invalid` } });
  const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, status: DocCaseStatus.ACTIVE, createdBy: user.id } });
  caseId = c.id;

  const app = makeApp();
  await new Promise<void>(r => { server = app.listen(0, () => { baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`; r(); }); });
}, 30_000);

afterEach(async () => {
  await prisma.document.deleteMany({ where: { tenantId } });
  objects.clear();
});

afterAll(async () => {
  delete process.env.VIRUS_SCAN_ENABLED;
  if (server) await new Promise<void>(r => server.close(() => r()));
  await prisma.docCaseEvent.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docCase.deleteMany({ where: { tenantId } });
  await prisma.lead.deleteMany({ where: { tenantId } });
  await prisma.auditLog.deleteMany({ where: { tenantId } });
  await prisma.userRole.deleteMany({ where: { userId } });
  await prisma.rolePermission.deleteMany({ where: { roleId } });
  await prisma.session.deleteMany({ where: { tenantId } });
  await prisma.role.deleteMany({ where: { tenantId } });
  await prisma.user.deleteMany({ where: { tenantId } });
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await prisma.$disconnect();
}, 30_000);

describe('scanning OFF', () => {
  it('refuses doc/xls/zip at presign with an actionable message', async () => {
    scanOff();
    for (const f of FIXTURES.filter(x => x.scanGated)) {
      const r = await presign(f.file, f.ct, f.bytes.length);
      expect(r.status).toBe(400);
      expect(r.json.message).toBe('DOC/XLS/ZIP require virus scanning; scanning is disabled.');
    }
  });

  it('still accepts pdf, jpg, png, docx and xlsx end to end', async () => {
    scanOff();
    for (const f of FIXTURES.filter(x => !x.scanGated)) {
      const pre = await presign(f.file, f.ct, f.bytes.length);
      expect(pre.status).toBe(200);
      stage(f.bytes, f.ct);
      const conf = await confirm(pre.json.data!.uploadId, f.file);
      expect(conf.status).toBe(200);
    }
    expect(await prisma.document.count({ where: { tenantId } })).toBe(5);
  });
});

describe('scanning flipped off mid-flight (fail safe)', () => {
  it('refuses at the gate and deletes the staged object', async () => {
    scanOn();
    const f = FIXTURES.find(x => x.file === 'a.zip')!;
    const pre = await presign(f.file, f.ct, f.bytes.length);
    expect(pre.status).toBe(200);                       // allowed while scanning was on
    const key = stage(f.bytes, f.ct);
    expect(objects.has(key)).toBe(true);

    scanOff();                                          // operator switches scanning off mid-upload
    const conf = await confirm(pre.json.data!.uploadId, f.file);
    expect(conf.status).toBe(400);
    expect(conf.json.message).toBe('DOC/XLS/ZIP require virus scanning; scanning is disabled.');
    expect(objects.has(key)).toBe(false);               // staged object dropped, never promoted
    expect(await prisma.document.count({ where: { tenantId } })).toBe(0);
  });
});

describe('scanning ON (clean scanner)', () => {
  it('accepts all eight types and the ZIP round-trips byte-identically', async () => {
    scanOn();
    for (const f of FIXTURES) {
      const pre = await presign(f.file, f.ct, f.bytes.length);
      expect(pre.status).toBe(200);
      stage(f.bytes, f.ct);
      const conf = await confirm(pre.json.data!.uploadId, f.file);
      expect(conf.status).toBe(200);
    }
    expect(await prisma.document.count({ where: { tenantId } })).toBe(8);

    const dl = await fetch(`${baseUrl}${DOCS}/cases/${caseId}/documents/download-all`, { headers: { Authorization: `Bearer ${token}` } });
    expect(dl.status).toBe(200);
    const files = unzipSync(new Uint8Array(Buffer.from(await dl.arrayBuffer())));
    for (const f of FIXTURES) {
      const entry = files[`ScanGate Co/${f.file}`];
      expect(entry).toBeDefined();                       // original name + extension
      expect(sha(entry)).toBe(sha(f.bytes));             // byte-for-byte
    }
  });
});

describe('rejection messages tell the truth about what is on offer', () => {
  const EXCLUDED: Array<[string, string]> = [
    ['p.svg',  'image/svg+xml'],
    ['p.docm', 'application/vnd.ms-word.document.macroEnabled.12'],
  ];

  it('scanning OFF: an excluded type is offered only the five effective types', async () => {
    scanOff();
    for (const [file, ct] of EXCLUDED) {
      const r = await presign(file, ct, 1024);
      expect(r.status).toBe(400);
      const msg = r.json.message!;
      expect(msg).toContain('application/pdf');
      expect(msg).toContain(DOCX);
      // the whole point: never advertise what the server would then refuse
      expect(msg).not.toContain('application/msword');
      expect(msg).not.toContain('application/vnd.ms-excel');
      expect(msg).not.toContain('application/zip');
      expect(msg).not.toContain('x-zip-compressed');
    }
  });

  it('scanning OFF: a scan-gated type gets the scan-gate message, not a list', async () => {
    scanOff();
    for (const f of FIXTURES.filter(x => x.scanGated)) {
      const r = await presign(f.file, f.ct, 1024);
      expect(r.status).toBe(400);
      expect(r.json.message).toBe('DOC/XLS/ZIP require virus scanning; scanning is disabled.');
    }
  });

  it('scanning ON: an excluded type sees the full nine-type list, which is then accurate', async () => {
    scanOn();
    for (const [file, ct] of EXCLUDED) {
      const r = await presign(file, ct, 1024);
      expect(r.status).toBe(400);
      const msg = r.json.message!;
      for (const t of ['application/pdf', 'application/msword', 'application/vnd.ms-excel', 'application/zip']) {
        expect(msg).toContain(t);
      }
    }
  });
});

describe('GET /upload-policy (staff observability)', () => {
  const policy = async () => {
    const r = await fetch(`${baseUrl}${DOCS}/upload-policy`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, data: (await r.json() as { data: Record<string, unknown> }).data };
  };

  it('reports the withheld types while scanning is off', async () => {
    scanOff();
    const r = await policy();
    expect(r.status).toBe(200);
    expect(r.data.virusScanEnabled).toBe(false);
    expect(r.data.maxFileSizeBytes).toBe(25 * 1024 * 1024);
    expect(r.data.allowedContentTypes).toHaveLength(5);
    expect(r.data.scanGatedContentTypes).toHaveLength(4);   // doc, xls, zip x2 MIMEs
  });

  it('reports everything on offer and nothing withheld while scanning is on', async () => {
    scanOn();
    const r = await policy();
    expect(r.data.virusScanEnabled).toBe(true);
    expect(r.data.allowedContentTypes).toHaveLength(9);
    expect(r.data.scanGatedContentTypes).toHaveLength(0);
  });

  it('is not public — no token, no answer', async () => {
    const r = await fetch(`${baseUrl}${DOCS}/upload-policy`);
    expect(r.status).toBe(401);
  });
});

describe('mandate path is identical in both modes', () => {
  it('refuses docx and 6MB whether scanning is on or off', async () => {
    for (const mode of [scanOn, scanOff]) {
      mode();
      const docx = await post(`/api/v1/cases/${caseId}/mandate/firm-upload-url`, { fileName: 'a.docx', contentType: DOCX, fileSizeBytes: 1024 });
      expect(docx.status).toBe(400);
      const zip = await post(`/api/v1/cases/${caseId}/mandate/firm-upload-url`, { fileName: 'a.zip', contentType: 'application/zip', fileSizeBytes: 1024 });
      expect(zip.status).toBe(400);
      const big = await post(`/api/v1/cases/${caseId}/mandate/firm-upload-url`, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 6 * 1024 * 1024 });
      expect(big.status).toBe(400);
      // and a 4MB pdf still gets past validation in both modes
      const ok = await post(`/api/v1/cases/${caseId}/mandate/firm-upload-url`, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 4 * 1024 * 1024 });
      expect(ok.status).toBe(200);
    }
  });
});
