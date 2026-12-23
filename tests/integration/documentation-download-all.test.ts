/**
 * GET /api/v1/documentation/cases/:caseId/documents/download-all — streaming ZIP.
 * Real Postgres + the real documentation router; S3 is mocked so getObjectStream yields known bytes we can
 * checksum. Proves: ZIP integrity (sha256 per entry incl. binary, unicode names, deduped collisions), the
 * authz matrix (401 / 403 / 404 cross-tenant / 409 empty), ≥32MB streamed integrity, and audit rows written.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect, jest } from '@jest/globals';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';
import { Readable } from 'stream';
import { unzipSync, zipSync } from 'fflate';
import { PrismaClient, ScopeType, UserStatus, DocCaseStatus } from '@prisma/client';

import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { storageService } from '../../src/services/storage.service';
import { AppException } from '../../src/types/exceptions';

// S3 stand-in: getObjectStream yields the bytes we registered per storageKey (spy on the singleton the
// service actually calls — reliable regardless of jest.mock hoisting).
const mockStore = new Map<string, Buffer>();

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const BASE = '/api/v1/documentation';

let server: http.Server; let baseUrl: string;
let tenantId: string; let otherTenantId: string;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(BASE, createDocumentationRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: String(err) });
  });
  return app;
}

async function makeUser(tId: string) {
  return prisma.user.create({ data: { id: uid(), tenantId: tId, email: `dla-${uid()}@test.invalid`, password: await bcryptjs.hash('x', 4), status: UserStatus.ACTIVE }, select: { id: true } });
}
async function makeSession(userId: string, tId: string) {
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId, tenantId: tId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3.6e6), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return jwt.sign({ sessionId: sid, userId, tenantId: tId }, JWT_SECRET, { expiresIn: '1h' });
}
async function permId(slug: string) { const p = await prisma.permission.findFirst({ where: { slug } }); if (!p) throw new Error(`${slug} not seeded`); return p.id; }
async function grant(tId: string, slugs: string[]) {
  const user = await makeUser(tId);
  const role = await prisma.role.create({ data: { tenantId: tId, name: `R-${uid().slice(0, 8)}` } });
  for (const s of slugs) await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId(s) } });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  return { id: user.id, token: await makeSession(user.id, tId) };
}
async function makeCase(tId: string, company: string | null) {
  const lead = await prisma.lead.create({ data: { tenantId: tId, firstName: 'Dl', lastName: 'Client', company, email: `dla-${uid()}@test.invalid` } });
  const c = await prisma.docCase.create({ data: { tenantId: tId, leadId: lead.id, status: DocCaseStatus.ACTIVE, createdBy: uid() }, select: { id: true } });
  return c.id;
}
async function addDoc(tId: string, caseId: string, name: string, bytes: Buffer, originalFilename: string = name) {
  const storageKey = `k/${uid()}`;
  mockStore.set(storageKey, bytes);
  await prisma.document.create({ data: {
    tenantId: tId, caseId, category: 'GENERAL', name, originalFilename, storageKey,
    mimeType: 'application/octet-stream', sizeBytes: bytes.length, sourceChannel: 'FIRM_UPLOAD', uploadedByParty: 'FIRM',
  } });
}
async function getZip(caseId: string, token?: string) {
  const res = await fetch(`${baseUrl}${BASE}/cases/${caseId}/documents/download-all`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf };
}

beforeAll(async () => {
  jest.spyOn(storageService, 'getObjectStream').mockImplementation(async (key: string) => {
    const buf = mockStore.get(key);
    if (!buf) throw new Error(`no object ${key}`);
    return Readable.from(buf);
  });
  tenantId = uid(); otherTenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: 'DLA Tenant' } });
  await prisma.tenant.create({ data: { id: otherTenantId, name: 'DLA Other Tenant' } });
  const app = makeApp();
  await new Promise<void>(r => { server = app.listen(0, () => { baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`; r(); }); });
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>(r => server.close(() => r()));
  for (const t of [tenantId, otherTenantId]) {
    const users = await prisma.user.findMany({ where: { tenantId: t }, select: { id: true } });
    const roles = await prisma.role.findMany({ where: { tenantId: t }, select: { id: true } });
    await prisma.document.deleteMany({ where: { tenantId: t } });
    await prisma.docCase.deleteMany({ where: { tenantId: t } });
    await prisma.lead.deleteMany({ where: { tenantId: t } });
    await prisma.auditLog.deleteMany({ where: { tenantId: t } });
    await prisma.userRole.deleteMany({ where: { userId: { in: users.map(u => u.id) } } });
    await prisma.rolePermission.deleteMany({ where: { roleId: { in: roles.map(r => r.id) } } });
    await prisma.session.deleteMany({ where: { tenantId: t } });
    await prisma.role.deleteMany({ where: { tenantId: t } });
    await prisma.user.deleteMany({ where: { tenantId: t } });
    await prisma.tenant.delete({ where: { id: t } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 30_000);

describe('download-all authz', () => {
  it('401 without a token', async () => {
    const c = await makeCase(tenantId, 'Acme');
    expect((await getZip(c)).status).toBe(401);
  });
  it('403 for a staff token lacking doc:view', async () => {
    const u = await grant(tenantId, ['doc:preset:view']);
    const c = await makeCase(tenantId, 'Acme');
    expect((await getZip(c, u.token)).status).toBe(403);
  });
  it('404 for another tenant\'s case (cross-tenant isolation)', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(otherTenantId, 'Other Co');
    await addDoc(otherTenantId, c, 'x.pdf', Buffer.from('x'));
    expect((await getZip(c, u.token)).status).toBe(404);
  });
  it('409 for a case with no documents', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Acme');
    expect((await getZip(c, u.token)).status).toBe(409);
  });
});

describe('download-all ZIP integrity', () => {
  it('streams a company-foldered ZIP: sha256 per entry, binary, unicode names, deduped collisions, audit rows', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Açme/Corp Ltd'); // slash in company must be sanitized, not create a path
    const a = crypto.randomBytes(4096);
    const b = Buffer.from('binary \x00\x01\x02\xff payload', 'binary');
    const uni = Buffer.from('unicode entry content');
    await addDoc(tenantId, c, 'Report.pdf', a);
    await addDoc(tenantId, c, 'Report.pdf', b);     // collision → "Report (2).pdf"
    await addDoc(tenantId, c, '合同_契約.pdf', uni);  // unicode filename preserved

    const r = await getZip(c, u.token);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/zip');
    expect(Number(r.headers.get('x-total-bytes'))).toBe(a.length + b.length + uni.length);

    const files = unzipSync(new Uint8Array(r.buf));
    expect(sha(files['Açme_Corp Ltd/Report.pdf'])).toBe(sha(a));
    expect(sha(files['Açme_Corp Ltd/Report (2).pdf'])).toBe(sha(b));
    expect(sha(files['Açme_Corp Ltd/合同_契約.pdf'])).toBe(sha(uni));

    const events = await prisma.auditLog.findMany({ where: { tenantId, entityId: c } });
    const types = events.map(e => e.eventType);
    expect(types).toContain('DOCUMENTS_DOWNLOAD_ALL_STARTED');
    expect(types).toContain('DOCUMENTS_DOWNLOAD_ALL_COMPLETED');
  });

  // Regression: production rows carry a human requirement LABEL in Document.name ("PAN Card") and the
  // uploaded file's real name in Document.originalFilename ("pan_scan.pdf"). The ZIP entry must come from
  // originalFilename, or every extracted file lands extensionless and no OS can open it. Byte fidelity is
  // asserted per fixture against the exact stored object.
  it('names every entry from originalFilename and keeps bytes identical, across formats', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Byte Fidelity Co');

    // Real container/magic bytes per format, so a re-encode or text round-trip anywhere would show up.
    const NL = Buffer.from([0x0a]);
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4'), NL, crypto.randomBytes(2048), NL, Buffer.from('%%EOF'), NL]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(1024)]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(1024), Buffer.from([0xff, 0xd9])]);
    // OOXML = a ZIP inside the ZIP: proves nested deflate streams survive untouched.
    const ooxml = (part: string) => Buffer.from(zipSync({
      '[Content_Types].xml': new TextEncoder().encode(`<?xml version="1.0"?><Types part="${part}"/>`),
      'docProps/core.xml': crypto.randomBytes(512),
    }));
    const docx = ooxml('word');
    const xlsx = ooxml('xl');
    const big = crypto.randomBytes(11 * 1024 * 1024 + 7); // >10MB, streamed not buffered

    const fixtures: Array<{ label: string; file: string; bytes: Buffer }> = [
      { label: 'PAN Card',            file: 'pan_scan.pdf',                      bytes: pdf },
      { label: 'Photograph',          file: 'passport photo.png',                bytes: png },
      { label: 'Signature Specimen',  file: 'IMG_0042.JPG',                      bytes: jpg },
      { label: 'Board Resolution',    file: 'Board Resolution v2.docx',          bytes: docx },
      { label: 'Financials FY24',     file: 'Balance Sheet (final).xlsx',        bytes: xlsx },
      { label: 'Site Survey Scan',    file: 'survey.bin',                        bytes: big },
      { label: 'Acta de Nacimiento',  file: 'Acta de Nacimiento — señor.pdf',    bytes: pdf },
    ];
    for (const f of fixtures) await addDoc(tenantId, c, f.label, f.bytes, f.file);

    const r = await getZip(c, u.token);
    expect(r.status).toBe(200);
    const files = unzipSync(new Uint8Array(r.buf));

    for (const f of fixtures) {
      const entry = files[`Byte Fidelity Co/${f.file}`];
      expect(entry).toBeDefined();                 // original name AND extension preserved
      expect(entry.length).toBe(f.bytes.length);   // no truncation
      expect(sha(entry)).toBe(sha(f.bytes));       // byte-for-byte identical
    }
    // The display label must NOT be used as the entry name (that is the defect this guards).
    expect(Object.keys(files)).not.toContain('Byte Fidelity Co/PAN Card');
  }, 60_000);

  // Risk introduced by naming entries from originalFilename: labels were distinct per requirement,
  // uploaded filenames are not. Two "scan.pdf" in one case must both survive, extension intact.
  it('dedupes identical originalFilenames by suffixing the basename, never the extension', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Collision Co');
    const front = crypto.randomBytes(1024);
    const back = crypto.randomBytes(2048);
    await addDoc(tenantId, c, 'Aadhaar Front', front, 'scan.pdf');
    await addDoc(tenantId, c, 'Aadhaar Back', back, 'scan.pdf');

    const files = unzipSync(new Uint8Array((await getZip(c, u.token)).buf));
    const names = Object.keys(files).sort();
    expect(names).toEqual(['Collision Co/scan (2).pdf', 'Collision Co/scan.pdf']);
    for (const n of names) expect(n.endsWith('.pdf')).toBe(true);          // extension on BOTH
    expect([sha(files['Collision Co/scan.pdf']), sha(files['Collision Co/scan (2).pdf'])].sort())
      .toEqual([sha(front), sha(back)].sort());                            // both hash-match
  });

  // originalFilename is client-supplied at upload (validated only for length, 1-255), so the entry name
  // is hostile input. Order-independent assertions: shape, no traversal, no dot-only, byte multiset.
  it('neutralises hostile originalFilenames without losing bytes', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Hostile Co');
    const BS = String.fromCharCode(92);
    // 0x00 is NOT tested: Postgres rejects it in TEXT (SQLSTATE 22021), so no row can carry it.
    // 0x01-0x1f DO persist, so those are the reachable control-char case.
    const CTRL = String.fromCharCode(1) + String.fromCharCode(31);
    const hostile: Array<[string, string]> = [
      ['../../evil.pdf',        '.._.._evil.pdf'],
      // a colon would make PowerShell's Expand-Archive abort the entire archive
      [`C:${BS}x${BS}y.pdf`,     'C__x_y.pdf'],
      ['..',                    'document'],
      ['.',                     'document (2)'],   // second dot-only name hits the same fallback
      [`a${CTRL}b.pdf`,          'ab.pdf'],
      ['/etc/passwd',           '_etc_passwd'],
      [`${BS}${BS}srv${BS}share${BS}f.png`, '__srv_share_f.png'],
      ['  spaced   out .pdf ',  'spaced out .pdf'],
    ];
    const blobs: Buffer[] = [];
    for (const [raw] of hostile) {
      const b = crypto.randomBytes(256 + blobs.length);
      blobs.push(b);
      await addDoc(tenantId, c, `Label ${blobs.length}`, b, raw);
    }

    const files = unzipSync(new Uint8Array((await getZip(c, u.token)).buf));
    const names = Object.keys(files);
    expect(names.length).toBe(hostile.length);
    for (const n of names) {
      const parts = n.split('/');
      expect(parts.length).toBe(2);                      // exactly folder/name — no nesting, no traversal
      expect(parts[0]).toBe('Hostile Co');
      expect(['.', '..']).not.toContain(parts[1]);       // no dot-only entry
      expect(parts[1]).not.toContain(BS);
      expect(parts[1]).not.toMatch(/[:*?"<>|]/);   // illegal on Windows -> breaks Expand-Archive
      expect(parts[1]).not.toMatch(/[ -]/);
    }
    expect(names.sort()).toEqual(hostile.map(([, want]) => `Hostile Co/${want}`).sort());
    expect(names.map(n => sha(files[n])).sort()).toEqual(blobs.map(b => sha(b)).sort());
  });

  it('a company name outside Latin-1 downloads, and keeps its name', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'सूर्य ऊर्जा');
    await addDoc(tenantId, c, 'a.pdf', Buffer.from('a'));
    const r = await getZip(c, u.token);
    expect(r.status).toBe(200);
    expect(decodeURIComponent(r.headers.get('content-disposition')!.split("UTF-8''")[1])).toBe('सूर्य ऊर्जा-documents.zip');
  });

  it('streams a >=32MB file with byte-intact content (streamed, not truncated)', async () => {
    const u = await grant(tenantId, ['doc:view', 'doc:case:view-all']);
    const c = await makeCase(tenantId, 'Big Co');
    const big = crypto.randomBytes(32 * 1024 * 1024 + 7);
    await addDoc(tenantId, c, 'big.bin', big);

    const r = await getZip(c, u.token);
    expect(r.status).toBe(200);
    const files = unzipSync(new Uint8Array(r.buf));
    expect(sha(files['Big Co/big.bin'])).toBe(sha(big));
  }, 30_000);
});
