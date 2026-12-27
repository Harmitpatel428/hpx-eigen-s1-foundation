import { redisGet, redisSet } from '../../src/redis';
import { PermissionService } from '../../src/services/permission.service';

jest.mock('../../src/redis', () => ({ ...jest.requireActual('../../src/redis'), redisGet: jest.fn(), redisSet: jest.fn() }));

/** Every signed-in request asks here first, and Redis may stand on another continent: 225 ms a question, seen online on 2026-12-27. */
describe('remembered permissions', () => {
  const store = new Map<string, string>();
  let together = 0, trips = 0;
  const db = { userRole: { findMany: jest.fn() } };
  const service = new PermissionService(db as never);
  const may = (slug: string) => db.userRole.findMany.mockResolvedValue([{ scopeType: 'OWN', role: { permissions: [{ permission: { slug } }] } }]);

  beforeEach(() => {
    store.clear(); trips = 0; jest.clearAllMocks();
    jest.mocked(redisSet).mockImplementation(async (key, value) => { store.set(key, value); });
    jest.mocked(redisGet).mockImplementation(async (key) => {
      if (!together++) trips++; // questions sent while another is on its way share its trip
      const value = store.get(key) ?? null;
      await new Promise((ok) => setTimeout(ok, 5));
      together--;
      return value;
    });
  });

  it('come back in one trip, also after a role has changed', async () => {
    may('lead:view');
    await service.getPermissionManifest('person', 'firm-a');
    trips = 0;
    expect(await service.getPermissionManifest('person', 'firm-a')).toHaveProperty('lead:view');
    expect(trips).toBe(1);

    store.set('tenant:firm-a:perm_version', '7'); // another server changed a role
    await service.getPermissionManifest('person', 'firm-a');
    trips = 0;
    await service.getPermissionManifest('person', 'firm-a');
    expect(trips).toBe(1);
  });

  it('are never older than the last change of a role', async () => {
    may('lead:view');
    await service.getPermissionManifest('person', 'firm-b');
    store.set('tenant:firm-b:perm_version', '2');
    may('lead:edit');
    const now = await service.getPermissionManifest('person', 'firm-b');
    expect(now).toHaveProperty('lead:edit');
    expect(now).not.toHaveProperty('lead:view');
  });
});
