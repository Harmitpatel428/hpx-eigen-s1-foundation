# API Changelog

## 2026-12-09

### Documents — viewing moves to an authenticated endpoint

**New: `GET|HEAD /api/v1/documentation/files/:id/content`.** Streams a document's bytes through the
application behind the normal authentication, `doc:view`, and the existing case scope
(`assignedTo` | `processAssignedTo` | `lead.ownerId`), re-checked on **every** request.

**Removed: `GET /api/v1/documentation/files/:id/view-url`.** It returned a pre-signed Cloudflare R2
URL with a 900-second TTL. That URL was a bearer credential: anyone holding it could fetch the file
straight from storage with no authentication, no tenant check and no audit entry, and the
application could not revoke it. Possession of a URL now grants nothing.

**What users will notice**
- Documents open in an in-app viewer tab (`/documents/file/:id/preview`) instead of a storage link.
  **Document links can no longer be shared or bookmarked** — every open re-checks permission, and
  signing out ends access immediately.
- **Previously issued document links stop working within 15 minutes** of this release, as their TTL
  expires. Re-open the document in the app.
- **Files over 25 MB are not previewed in the browser.** Chromium offers a streamed "Save to disk";
  other browsers should use **Download All** on the case.
- **Office and ZIP files download rather than render**, as they always have. Only PDF, JPEG and PNG
  display inline; anything else is served `Content-Disposition: attachment`.

**Contract details**
- `Range` is supported: a single `bytes=` range returns `206` with `Content-Range`; an unsatisfiable
  range returns `416` with `Content-Range: bytes */<size>`. A multi-range, malformed, or
  non-`bytes` unit header is ignored and the full body is returned with `200` (RFC 9110 14.2).
- `HEAD` returns the same headers with no body and without reading the object.
- Every response carries `Cache-Control: private, no-store`.
- `Content-Type` is decided server-side from a closed inline allowlist, never echoed from stored
  metadata. `Content-Disposition` filenames are RFC 5987-encoded.
- Errors are uniform: `401` unauthenticated; `403` without `doc:view`; `404` for a document that is
  out of scope, in another tenant, or absent — these are deliberately indistinguishable to the
  caller. Storage failures are `503`.
- Reads are audited (grants and denials), de-duplicated per document per short window so a PDF
  viewer's `Range` requests produce one audit entry rather than dozens.

**Unchanged**
- **Uploads.** Pre-signed `PUT` upload URLs are untouched.
- **Download All** (`/cases/:caseId/documents/download-all`).
- **Mandate files.** `GET /api/v1/mandate/uploads/:uploadId/view-url` still works exactly as before
  and is unaffected by this release.

## 2026-09-25

### Leads — notes moved off the lead payload
- **`PATCH`/`PUT /api/v1/leads/:id` no longer accepts `notes`.** The field was silently ignored after
  the notes single-source-of-truth change; it is now removed from the update contract
  (`UpdateLeadInput` + route body type). Note writes go to the notes endpoints
  (`/api/v1/leads/:id/notes`). The legacy `Lead.notes` column is no longer written by lead updates.
- **`POST /api/v1/leads`** still accepts `notes` — an initial "first note" that is created as a real
  `leadNote` row atomically with the lead (not written to `Lead.notes`).
- **`POST /api/v1/leads/import`**: notes ≤500 chars become `leadNote` rows; oversize (>500) notes are
  preserved verbatim in the legacy `Lead.notes` column for manual review; re-import no longer
  overwrites notes.
