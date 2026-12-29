/** A file store in memory, so that no test reaches the real one. Call `fakeStore()` before anything is uploaded. */
import { jest } from '@jest/globals';
import * as crypto from 'crypto';
import { Readable } from 'stream';
import { storageService } from '../../src/services/storage.service';
import { ComponentFilingService } from '../../src/services/component-filing.service';
import { prisma } from './process-world';

export const objects = new Map<string, { body: Buffer; contentType: string }>();
export const PDF = Buffer.concat([Buffer.from('%PDF-'), crypto.randomBytes(64)]);
export const filings = new ComponentFilingService(prisma);
let lastKey = '';

export function fakeStore() {
  const there = (key: string) => { const o = objects.get(key); if (!o) throw Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }); return o; };
  jest.spyOn(storageService, 'generateUploadUrl').mockImplementation(async (key: string) => { lastKey = key; return { url: 'https://files.test/put', expiresAt: new Date() }; });
  jest.spyOn(storageService, 'headObject').mockImplementation(async (key: string) => { const o = objects.get(key); return o ? { exists: true, contentLength: o.body.length, contentType: o.contentType } : { exists: false }; });
  jest.spyOn(storageService, 'getObjectBytes').mockImplementation(async (key: string) => there(key).body);
  jest.spyOn(storageService, 'getObject').mockImplementation(async (key: string) => ({ body: Readable.from([there(key).body]), contentLength: there(key).body.length }));
  jest.spyOn(storageService, 'copyObject').mockImplementation(async (from: string, to: string) => { objects.set(to, there(from)); });
  jest.spyOn(storageService, 'deleteObject').mockImplementation(async (key: string) => { objects.delete(key); });
}

type Ctx = { tenantId: string; userId: string };
type May = { viewAll: boolean; documentation: boolean };
/** What the browser does: asks for an address, then sends the file there. */
export async function upload(ctx: Ctx, selectionId: string, may: May, name = 'ack.pdf', contentType = 'application/pdf', body = PDF) {
  const { uploadId } = await filings.uploadUrl(ctx, selectionId, { fileName: name, contentType, fileSizeBytes: body.length }, may);
  objects.set(lastKey, { body, contentType });
  return { uploadId, fileName: name };
}
export async function enter(ctx: Ctx, selectionId: string, may: May, number: string, filedOn: string) {
  return filings.file(ctx, selectionId, { number, filedOn, ...(await upload(ctx, selectionId, may)) }, may);
}
/** The one way to finish a component once deadlines are on: one person files, another checks. */
export async function finish(filer: Ctx, checker: Ctx, selectionId: string, filedOn: string, number = `N-${crypto.randomUUID().slice(0, 8)}`) {
  const all = { viewAll: true, documentation: true }, { filingId } = await enter(filer, selectionId, all, number, filedOn);
  await filings.check(checker, selectionId, { filingId, right: true }, all);
  return filingId;
}
