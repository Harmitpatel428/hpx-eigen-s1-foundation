/**
 * src/domain/document-upload.ts — the Documentation allowlist is a security control, so the
 * closed set, the extension/MIME agreement and the magic families each get a check here.
 * Pure functions: no DB, no network.
 */
import { describe, it, expect } from '@jest/globals';
import {
  DOCUMENT_POLICY,
  SCAN_GATED_CONTENT_TYPES,
  isAllowedDocumentContentType,
  isScanGatedContentType,
  effectiveDocumentContentTypes,
  documentExtensionMatchesContentType,
  matchesDocumentMagic,
} from '../../src/domain/document-upload';
import { MANDATE_POLICY, isAllowedContentType } from '../../src/domain/mandate';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const head = (...b: number[]) => Buffer.concat([Buffer.from(b), Buffer.alloc(64)]);
const PDF = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(64)]);
const JPEG = head(0xff, 0xd8, 0xff, 0xe0);
const PNG = head(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const OLE2 = head(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
const ZIP = head(0x50, 0x4b, 0x03, 0x04);
const ZIP_EMPTY = head(0x50, 0x4b, 0x05, 0x06);
const MZ = head(0x4d, 0x5a, 0x90, 0x00); // Windows executable

describe('document upload policy', () => {
  it('caps documents at 25MB and leaves the mandate cap at 5MB', () => {
    expect(DOCUMENT_POLICY.MAX_FILE_SIZE_BYTES).toBe(25 * 1024 * 1024);
    expect(MANDATE_POLICY.MAX_FILE_SIZE_BYTES).toBe(5 * 1024 * 1024);
  });

  it('accepts exactly the eight document types when scanning is ON, and nothing else', () => {
    for (const ct of ['application/pdf', 'image/jpeg', 'image/png', 'application/msword', DOCX,
      'application/vnd.ms-excel', XLSX, 'application/zip', 'application/x-zip-compressed']) {
      expect(isAllowedDocumentContentType(ct, true)).toBe(true);
    }
    // svg/html carry active content; exe is executable; docm/xlsm are macro-enabled.
    // None of these is ever allowed, with scanning on or off.
    for (const ct of ['image/svg+xml', 'text/html', 'application/x-msdownload',
      'application/vnd.ms-word.document.macroEnabled.12',
      'application/vnd.ms-excel.sheet.macroEnabled.12', 'text/plain', '']) {
      expect(isAllowedDocumentContentType(ct, true)).toBe(false);
      expect(isAllowedDocumentContentType(ct, false)).toBe(false);
    }
  });

  it('withholds doc/xls/zip while scanning is OFF and keeps the other five', () => {
    for (const ct of SCAN_GATED_CONTENT_TYPES) {
      expect(isScanGatedContentType(ct)).toBe(true);
      expect(isAllowedDocumentContentType(ct, true)).toBe(true);
      expect(isAllowedDocumentContentType(ct, false)).toBe(false);   // the stop-ship gap
    }
    // OOXML is a ZIP container but is NOT scan-gated: no macros without the docm/xlsm type.
    for (const ct of ['application/pdf', 'image/jpeg', 'image/png', DOCX, XLSX]) {
      expect(isScanGatedContentType(ct)).toBe(false);
      expect(isAllowedDocumentContentType(ct, false)).toBe(true);
    }
    expect(effectiveDocumentContentTypes(true)).toHaveLength(9);     // 8 types, zip has 2 MIMEs
    expect(effectiveDocumentContentTypes(false)).toHaveLength(5);
    expect([...effectiveDocumentContentTypes(false)])
      .toEqual(['application/pdf', 'image/jpeg', 'image/png', DOCX, XLSX]);
  });

  it('keeps the mandate allowlist narrow — widening documents must not widen mandate', () => {
    expect([...MANDATE_POLICY.ALLOWED_CONTENT_TYPES]).toEqual(['application/pdf', 'image/jpeg', 'image/png']);
    for (const ct of [DOCX, XLSX, 'application/zip', 'application/msword']) {
      expect(isAllowedContentType(ct)).toBe(false);
    }
  });

  it('requires the extension to agree with the declared content type', () => {
    expect(documentExtensionMatchesContentType('a.pdf', 'application/pdf')).toBe(true);
    expect(documentExtensionMatchesContentType('A.PDF', 'application/pdf')).toBe(true);
    expect(documentExtensionMatchesContentType('a.jpeg', 'image/jpeg')).toBe(true);
    expect(documentExtensionMatchesContentType('a.zip', 'application/x-zip-compressed')).toBe(true);
    // disagreements and unlisted extensions
    expect(documentExtensionMatchesContentType('a.pdf', 'application/zip')).toBe(false);
    expect(documentExtensionMatchesContentType('a.docx', 'application/msword')).toBe(false);
    expect(documentExtensionMatchesContentType('a.docm', DOCX)).toBe(false);
    expect(documentExtensionMatchesContentType('a.exe', 'application/pdf')).toBe(false);
    expect(documentExtensionMatchesContentType('noextension', 'application/pdf')).toBe(false);
  });

  it('matches magic at family level and rejects a mismatch', () => {
    expect(matchesDocumentMagic('application/pdf', PDF)).toBe(true);
    expect(matchesDocumentMagic('image/jpeg', JPEG)).toBe(true);
    expect(matchesDocumentMagic('image/png', PNG)).toBe(true);
    expect(matchesDocumentMagic('application/zip', ZIP)).toBe(true);
    expect(matchesDocumentMagic('application/zip', ZIP_EMPTY)).toBe(true);
    // OLE2 is one compound-file family: .doc and .xls are indistinguishable by magic, by design.
    expect(matchesDocumentMagic('application/msword', OLE2)).toBe(true);
    expect(matchesDocumentMagic('application/vnd.ms-excel', OLE2)).toBe(true);
    // OOXML is a ZIP container — family-level only, no deep subtype parsing.
    expect(matchesDocumentMagic(DOCX, ZIP)).toBe(true);
    expect(matchesDocumentMagic(XLSX, ZIP)).toBe(true);

    expect(matchesDocumentMagic('application/pdf', MZ)).toBe(false);   // exe renamed .pdf
    expect(matchesDocumentMagic(DOCX, JPEG)).toBe(false);              // jpeg bytes in a .docx
    expect(matchesDocumentMagic('application/zip', OLE2)).toBe(false);
    expect(matchesDocumentMagic('image/png', JPEG)).toBe(false);
    expect(matchesDocumentMagic('image/svg+xml', PDF)).toBe(false);    // unlisted type never matches
    expect(matchesDocumentMagic('application/pdf', Buffer.alloc(2))).toBe(false); // too short
  });
});
