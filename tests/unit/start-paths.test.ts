import { readFileSync } from 'fs';

/**
 * New permissions reach the administrators through the seed. A start path that only migrates leaves them without:
 * on 2026-12-27 the owner of a firm could not find where to change its name.
 */
it.each(['Dockerfile', 'deploy/supervisord.conf', 'render.yaml', 'render-deploy.sh'])('%s seeds the permissions before the server starts', (path) => {
  const file = readFileSync(path, 'utf8').replace(/^\s*[#;].*$/gm, '');
  expect(file).toContain('npm run deploy:db');
  expect(file).not.toMatch(/prisma migrate deploy/);
});
