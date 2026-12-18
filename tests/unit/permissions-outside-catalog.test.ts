import { describe, it, expect } from '@jest/globals';
import { permissionsOutsideCatalog } from '../../prisma/permission-copy';

describe('permissionsOutsideCatalog', () => {
  it('returns only rows whose slug is not in the catalog', () => {
    const rows = [{ slug: 'a:view' }, { slug: 'legacy:old' }, { slug: 'b:edit' }];
    expect(permissionsOutsideCatalog(rows, ['a:view', 'b:edit'])).toEqual([{ slug: 'legacy:old' }]);
  });

  it('returns nothing when every row is in the catalog', () => {
    expect(permissionsOutsideCatalog([{ slug: 'a:view' }], ['a:view', 'x'])).toEqual([]);
  });
});
