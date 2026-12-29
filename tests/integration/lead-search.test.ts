/** The client search: every place it looks, asked in steps, and never outside what the person may see. */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Tenant } from '@prisma/client';
import { normalizePhone } from '../../src/utils/phone.util';
import { openWorld, Person, World } from '../helpers/world';

let w: World, firm: Tenant, other: Tenant, admin: Person, seller: Person;
const client: Record<string, string> = {};

async function lead(name: string, tenantId: string, data: Record<string, unknown>) {
  client[name] = (await w.prisma.lead.create({ data: { tenantId, firstName: 'Plain', lastName: 'Person', ...data } })).id;
}
const contact = (name: string, data: Record<string, unknown>) =>
  w.prisma.contact.create({ data: { tenantId: firm.id, leadId: client[name], firstName: 'C', lastName: 'C', ...data } });

beforeAll(async () => {
  w = await openWorld();
  firm = await w.firm('Search Firm'); other = await w.firm('Other Search Firm');
  admin = await w.staff(firm, 'admin'); seller = await w.staff(firm, ['lead:view'], {}, 'OWN');
  await lead('first', firm.id, { firstName: 'Quillon', ownerId: seller.id });
  await lead('last', firm.id, { lastName: 'McQuillon' });
  await lead('company', firm.id, { company: 'QUILLON Traders' });
  await lead('email', firm.id, { email: 'office@quillon.test' });
  await lead('contactMail', firm.id, {}); await contact('contactMail', { email: 'hello@quillon.test' });
  await lead('phone', firm.id, { phone: '+91 97222 33441' });
  await lead('contactPhone', firm.id, {}); await contact('contactPhone', { phone: '+91 97222 33442' });
  await lead('oldNumber', firm.id, {});
  await w.prisma.leadPhone.create({ data: { tenantId: firm.id, leadId: client.oldNumber, phoneOriginal: '97222 33443', phoneNormalized: normalizePhone('97222 33443'), status: 'INACTIVE' } });
  await lead('goneContact', firm.id, {}); await contact('goneContact', { email: 'gone@quillon.test', deletedAt: new Date() });
  await lead('deleted', firm.id, { firstName: 'Quillon', deletedAt: new Date() });
  await lead('foreign', other.id, { firstName: 'Quillon', email: 'x@quillon.test', phone: '+91 97222 33449' });
}, 60_000);
afterAll(() => w.close(), 60_000);

const find = async (search: string, as = admin) => {
  const res = await w.call('GET', `/leads?${new URLSearchParams({ search, pageSize: '100' })}`, { as });
  expect(res.status).toBe(200);
  expect(res.body.total).toBe(res.body.data.length);
  return res.body.data.map((l: { id: string }) => Object.keys(client).find(k => client[k] === l.id)).sort();
};
const named = ['company', 'contactMail', 'email', 'first', 'last'];

describe('the client search', () => {
  it('looks at names, company, email and the emails of contacts', async () => { expect(await find('quillon')).toEqual(named); });

  it('looks at the phone, the phones of contacts and earlier numbers', async () => {
    expect(await find('97222')).toEqual(['contactPhone', 'phone']);
    expect(await find('97222 33443')).toEqual(['oldNumber']);
    expect(await find('+91 97222 33441')).toEqual(['phone']);
  });

  it('also takes one or two letters, and finds nobody when nobody fits', async () => {
    expect(await find('qu')).toEqual(named);
    expect(await find('nobody at all')).toEqual([]);
  });

  it('keeps to the clients the person may see, and to the firm', async () => {
    expect(await find('quillon', seller)).toEqual(['first']);
    expect(await find('97222', seller)).toEqual([]);
    expect(await find('quillon', await w.staff(other, 'admin'))).toEqual(['foreign']);
  });

  it('finds the same clients when thousands of contacts fit', async () => {
    await w.prisma.lead.createMany({ data: Array.from({ length: 2001 }, (_, i) => ({ tenantId: other.id, firstName: 'Many', lastName: `${i}` })) });
    const many = await w.prisma.lead.findMany({ where: { tenantId: other.id, firstName: 'Many' }, select: { id: true } });
    await w.prisma.contact.createMany({ data: many.map(({ id }, i) => ({ tenantId: other.id, leadId: id, firstName: 'C', lastName: 'C', email: `c${i}@crowd.test` })) });
    const res = await w.call('GET', '/leads?search=crowd.test&pageSize=50', { as: await w.staff(other, 'admin') });
    expect(res.body.total).toBe(2001);
    expect(await find('crowd.test')).toEqual([]);
  }, 60_000);
});
