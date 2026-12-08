/**
 * Documentation-department upload policy — INDEPENDENT of MANDATE_POLICY.
 *
 * The mandate / client-portal path keeps its own narrower rules (pdf, jpeg, png; 5 MB) in
 * src/domain/mandate.ts and imports nothing from here. Widening the document allowlist must
 * never widen the mandate one, so the two are separate objects with separate predicates.
 *
 * Bytes are stored verbatim. Nothing on the server converts, re-saves, strips macros from, or
 * extracts an uploaded file — a ZIP or an OLE2 document is one opaque object from presign to
 * download. The only inspection is the magic-family check below (first 8 bytes) and the virus
 * scan, which hands clamd the container as-is and never unpacks it in application code.
 *
 * The allowlist stays explicit and closed: an unlisted content type is rejected, there is no
 * "accept anything" branch. svg / html are excluded (active content rendered in a browser) and
 * so are exe and the macro-enabled OOXML types (docm / xlsm), which carry their own MIME types
 * and their own extensions and therefore fail both the type check and the extension check.
 */

export const DOCUMENT_POLICY = {
  PRESIGNED_URL_SECONDS: 900,
  MAX_FILE_SIZE_BYTES: 25 * 1024 * 1024,
  ALLOWED_CONTENT_TYPES: [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'application/msword',                                                        // .doc  (OLE2)
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',   // .docx (ZIP)
    'application/vnd.ms-excel',                                                  // .xls  (OLE2)
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',         // .xlsx (ZIP)
    'application/zip',                                                           // .zip
    'application/x-zip-compressed',                                              // .zip — what Windows Chrome/Edge report
  ] as readonly string[],
} as const;

/** Magic-byte family. Deliberately family-level: a container's subtype is not probed. */
type Family = 'pdf' | 'jpeg' | 'png' | 'ole2' | 'zip';

const FAMILY_OF: Record<string, Family> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'application/msword': 'ole2',
  'application/vnd.ms-excel': 'ole2',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
};

/** Which content types each allowed extension may declare. Lowercased, leading dot. */
const TYPES_FOR_EXT: Record<string, readonly string[]> = {
  '.pdf':  ['application/pdf'],
  '.jpg':  ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png':  ['image/png'],
  '.doc':  ['application/msword'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xls':  ['application/vnd.ms-excel'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.zip':  ['application/zip', 'application/x-zip-compressed'],
};

const startsWith = (b: Buffer, sig: readonly number[]): boolean =>
  b.length >= sig.length && sig.every((v, i) => b[i] === v);

/**
 * First-bytes signature per family. OLE2/CFB cannot tell .doc from .xls — both are the same
 * compound-file container — so the check is family-level and the real name is kept in
 * Document.originalFilename. PK 05 06 is the empty archive, which is still a valid ZIP.
 */
const FAMILY_MAGIC: Record<Family, (b: Buffer) => boolean> = {
  pdf:  (b) => startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]),                          // %PDF-
  jpeg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  png:  (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ole2: (b) => startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  zip:  (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06]),
};

/** The extension as stored, lowercased and including the dot; '' when the name has none. */
export function documentExtension(fileName: string): string {
  const dot = String(fileName ?? '').lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot).toLowerCase() : '';
}

export function isAllowedDocumentContentType(contentType: string): boolean {
  return DOCUMENT_POLICY.ALLOWED_CONTENT_TYPES.includes(contentType);
}

/** The declared content type must be one this extension is allowed to claim. */
export function documentExtensionMatchesContentType(fileName: string, contentType: string): boolean {
  const allowed = TYPES_FOR_EXT[documentExtension(fileName)];
  return !!allowed && allowed.includes(contentType);
}

/** The stored bytes must open with the signature of the declared type's family. */
export function matchesDocumentMagic(contentType: string, bytes: Buffer): boolean {
  const family = FAMILY_OF[contentType];
  return family ? FAMILY_MAGIC[family](bytes) : false;
}

/** Human-readable extension list, for validation messages. */
export const DOCUMENT_ALLOWED_EXTENSIONS = Object.keys(TYPES_FOR_EXT);
