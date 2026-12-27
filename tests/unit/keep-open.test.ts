import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect, it } from '@jest/globals';
import { keepOpen } from '../../src/config/keep-open';

it('tells the proxy in front that an idle connection stays open for two minutes', async () => {
  const server = keepOpen(http.createServer((_req, res) => res.end('ok')));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const agent = new http.Agent({ keepAlive: true });
  const header = await new Promise((done, fail) => http.get({ port: (server.address() as AddressInfo).port, agent }, (res) => { res.resume(); done(res.headers['keep-alive']); }).on('error', fail));
  agent.destroy(); server.close();
  expect(header).toBe('timeout=120'); // Node's own default is 5 seconds
});
