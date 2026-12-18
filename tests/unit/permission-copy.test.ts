/** Tooltip copy coverage: every catalog permission has its own plain-language ON / OFF / Example
 *  sentences. The catalog is source-scanned (prisma/seed-permissions.ts self-executes on import). */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { PERMISSION_COPY, missingPermissionCopy } from '../../prisma/permission-copy';

const SEED = fs.readFileSync(path.join(__dirname, '..', '..', 'prisma', 'seed-permissions.ts'), 'utf8');
const CATALOG = [...SEED.matchAll(/\{\s*slug:\s*'([^']+)',\s*module:/g)].map((m) => m[1]);
const FIELDS = ['when_on', 'when_off', 'example'] as const;

describe('permission tooltip copy', () => {
  it('scans the full catalog', () => {
    expect(CATALOG.length).toBe(95);
    expect(new Set(CATALOG).size).toBe(CATALOG.length);
  });

  it('every catalog slug has all three non-empty sentences', () => {
    expect(missingPermissionCopy(CATALOG)).toEqual([]);
  });

  it('has no copy for a slug outside the catalog', () => {
    expect(Object.keys(PERMISSION_COPY).filter((s) => !CATALOG.includes(s))).toEqual([]);
  });

  it('never reuses a sentence across slugs', () => {
    for (const f of FIELDS) {
      const seen = new Map<string, string>();
      const dupes: string[] = [];
      for (const [slug, c] of Object.entries(PERMISSION_COPY)) {
        const key = c[f].trim().toLowerCase();
        if (seen.has(key)) dupes.push(`${f}: ${seen.get(key)} = ${slug}`);
        else seen.set(key, slug);
      }
      expect(dupes).toEqual([]);
    }
  });

  it('missingPermissionCopy flags a slug with no copy or a blank field', () => {
    expect(missingPermissionCopy(['lead:view', 'not:a:real:slug'])).toEqual(['not:a:real:slug']);
  });
});
