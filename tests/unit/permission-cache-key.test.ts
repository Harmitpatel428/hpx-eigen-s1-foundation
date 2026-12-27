import { redisKeys } from '../../src/redis';

it('a new release does not go on with the permissions the one before remembered', () => {
  const before = process.env.RENDER_GIT_COMMIT;
  try {
    process.env.RENDER_GIT_COMMIT = 'a'.repeat(40); const old = redisKeys.userPerms('firm', 'person', 1);
    process.env.RENDER_GIT_COMMIT = 'b'.repeat(40);
    expect(redisKeys.userPerms('firm', 'person', 1)).not.toBe(old);
    expect(redisKeys.userPerms('firm', 'person', 2)).not.toBe(redisKeys.userPerms('firm', 'person', 1));
  } finally { if (before === undefined) delete process.env.RENDER_GIT_COMMIT; else process.env.RENDER_GIT_COMMIT = before; }
});
