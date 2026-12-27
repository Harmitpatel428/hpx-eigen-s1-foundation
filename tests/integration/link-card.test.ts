/** What WhatsApp and similar apps draw under a client-portal link. vercel.json sends only their robots here. */
import { openWorld, World } from '../helpers/world';

jest.setTimeout(30_000);
let w: World;
const before = process.env.FRONTEND_URL;
beforeAll(async () => { process.env.FRONTEND_URL = 'https://crm.example.com'; w = await openWorld(); }, 30_000);
afterAll(async () => { await w.close(); if (before === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = before; }, 30_000);

const FILE = 'Where is your file? See what happens next and what is needed from you.';
const NOBODY = { title: 'HPX EIGEN CRM', description: FILE, image: 'https://crm.example.com/icon-512.png', url: 'https://crm.example.com/client-portal' };
const card = (query: string) => w.call('GET', `/portal/card${query}`);
/** As a robot reads it. */
const read = (html: string) => Object.fromEntries([...html.matchAll(/<meta property="og:(title|description|image|url)" content="([^"]*)">/g)]
  .map(([, name, value]) => [name, value.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code))]));
async function firm(name: string, data: Record<string, unknown> = {}) {
  const made = await w.firm(name, data), owner = await w.staff(made, 'admin');
  const { portalUrl } = (await w.call('GET', '/firm', { as: owner })).body;
  return { made, owner, portalUrl, at: `?at=${portalUrl.replace('/p/', '')}` };
}

it('shows the firm’s name, with HPX Eigen’s icon while the firm has no logo', async () => {
  const { at, portalUrl } = await firm('Cardinal Advisers');
  const reply = await card(at);
  expect([reply.status, read(reply.text)]).toEqual([200, { title: 'Cardinal Advisers', description: FILE, image: 'https://crm.example.com/icon-512.png', url: `https://crm.example.com${portalUrl}` }]);
  expect(reply.text).toMatch(/^<!doctype html><html lang="en">/);
});

it('shows the firm’s own logo once there is one, and Hindi words for a firm that chose Hindi', async () => {
  const { owner, at } = await firm('Saral Card Filings');
  const png = Buffer.alloc(200); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png); png.writeUInt32BE(400, 16); png.writeUInt32BE(400, 20);
  const { logoUrl } = (await w.call('PUT', '/firm/logo', { as: owner, body: { image: png.toString('base64') } })).body;
  expect((await w.call('PATCH', '/firm', { as: owner, body: { language: 'hi' } })).status).toBe(200);
  const { text } = await card(at);
  expect(read(text)).toMatchObject({ title: 'Saral Card Filings', description: 'आपकी फ़ाइल कहाँ है? देखें कि आगे क्या होगा और आपसे क्या चाहिए।', image: `https://crm.example.com${logoUrl}` });
  expect(text).toContain('<html lang="hi">');
  expect((await w.call('GET', new URL(read(text).image).pathname)).status).toBe(200);
});

it('uses a firm’s own web address when it has one', async () => {
  const made = await w.firm('Own Address Tax');
  await w.prisma.portalAddress.create({ data: { value: 'portal.own-address.test', tenantId: made.id } });
  expect(read((await card('?at=portal.own-address.test')).text)).toMatchObject({ title: 'Own Address Tax', url: 'https://portal.own-address.test/' });
});

it('never guesses a firm: no address, an unknown one, and a name that waits for its review look alike', async () => {
  const held = await w.firm('Reserve Bank Portal', { nameHeldAt: new Date() });
  await w.prisma.portalAddress.create({ data: { value: 'held-card', tenantId: held.id } });
  for (const query of ['', '?at=', '?at=nobody-here', '?at=held-card', '?at=a&at=b', '?at[x]=1', '?at=%3Cscript%3E', `?at=${'a'.repeat(5000)}`, '?at=%00']) {
    const { status, text } = await card(query);
    expect([query, status, read(text)]).toEqual([query, 200, NOBODY]);
  }
});

it('cannot be made to carry markup, and is not kept anywhere', async () => {
  const { at } = await firm('Rao "Quick" & <script>alert(1)</script> Sons');
  const { text, headers } = await card(at);
  expect(read(text).title).toBe('Rao "Quick" & <script>alert(1)</script> Sons');
  expect(text).not.toMatch(/<script|"Quick"/);
  expect([headers.get('content-type'), headers.get('cache-control'), headers.get('content-security-policy'), headers.get('x-content-type-options')])
    .toEqual(['text/html; charset=utf-8', 'no-store', "default-src 'none'; sandbox", 'nosniff']);
});
