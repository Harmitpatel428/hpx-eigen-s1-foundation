/** Case IDs carry the firm's own letters. The 8 characters after them find the file for good. Real app, real Postgres. */
import * as crypto from 'crypto';
import { openWorld, Person, World } from '../helpers/world';
import { caseCodeOf, writeCaseNumber, newCaseCode } from '../../src/domain/caseNumber';

jest.setTimeout(30_000);
let w: World;
let leads = 0;
beforeAll(async () => { w = await openWorld(); }, 30_000);
afterAll(async () => { await w.close(); }, 30_000);

const lead = (tenantId: string) => w.prisma.lead.create({ data: { tenantId, firstName: 'Asha', lastName: 'Verma', email: `l-${crypto.randomUUID()}@client.test`, phone: `+91982502${1000 + ++leads}`, stage: 'QUALIFIED' } });
/** A file with a chosen ID, already visible to the client. */
async function file(tenantId: string, caseNumber: string | null, caseCode: string | null = null) {
  return w.prisma.docCase.create({ data: { tenantId, leadId: (await lead(tenantId)).id, caseNumber, caseCode, createdBy: crypto.randomUUID(), status: 'ACTIVE', portalEnabledAt: new Date(), portalPhoneLast4: '2001', portalPhoneSnapshot: '919825022001' } });
}
const handOff = async (who: Person) => w.call('POST', `/leads/${(await lead(who.tenantId)).id}/handoff/confirm`, { as: who });

describe('new files', () => {
  it('carry the letters the firm chose, from the hand-off and from the "make an ID" button alike', async () => {
    const firm = await w.firm('Vfourub Letters', { casePrefix: 'V4UB' });
    const owner = await w.staff(firm, 'admin');
    const handed = await handOff(owner);
    expect(handed.status).toBeLessThan(300);
    const bare = await file(firm.id, null);
    const made = await w.call('POST', `/cases/${bare.id}/generate-case-id`, { as: owner });
    for (const caseNumber of [handed.body.data.caseNumber, made.body.data.caseNumber]) {
      expect(caseNumber).toMatch(/^V4UB-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect((await w.prisma.docCase.findUniqueOrThrow({ where: { caseNumber } })).caseCode).toBe(caseCodeOf(caseNumber));
    }
  });

  it('keep HPX for a firm from before this release until it chooses its letters', async () => {
    const owner = await w.staff(await w.firm('Quarry Tax'), 'admin');
    expect((await handOff(owner)).body.data.caseNumber).toMatch(/^HPX-/);
    await w.call('PATCH', '/firm', { as: owner, body: { casePrefix: 'quarry' } });
    expect((await handOff(owner)).body.data.caseNumber).toMatch(/^QUARRY-/);
  });
});

describe('an ID printed with older letters', () => {
  it('still finds the file: staff search, staff preview and the client portal', async () => {
    const firm = await w.firm('Reader Advisory', { casePrefix: 'READ' });
    const owner = await w.staff(firm, 'admin');
    const code = newCaseCode();
    const kase = await file(firm.id, writeCaseNumber('READ', code), code);
    for (const typed of [writeCaseNumber('HPX', code), writeCaseNumber('OLD', code).toLowerCase(), code]) {
      expect((await w.call('GET', `/cases/search?caseNumber=${encodeURIComponent(typed)}`, { as: owner })).body.data).toMatchObject([{ id: kase.id }]);
      expect((await w.call('GET', `/portal/preview/${encodeURIComponent(typed)}`, { as: owner })).body.data.caseNumber).toBe(writeCaseNumber('READ', code));
      expect((await w.call('POST', '/portal/verify', { body: { caseNumber: typed, phoneLast4: '2001' } })).status).toBe(200);
    }
  });

  it('works for a file the previous release made while this one was being installed (no code stored)', async () => {
    const firm = await w.firm('Halfway Advisory');
    const owner = await w.staff(firm, 'admin');
    const code = newCaseCode();
    const kase = await file(firm.id, writeCaseNumber('HPX', code));
    expect((await w.call('GET', `/cases/search?caseNumber=${code}`, { as: owner })).body.data).toMatchObject([{ id: kase.id }]);
  });

  it('never opens another firm’s file to staff', async () => {
    const [mine, theirs] = [await w.firm('Mine Letters'), await w.firm('Theirs Letters')];
    const owner = await w.staff(mine, 'admin');
    const code = newCaseCode();
    await file(theirs.id, writeCaseNumber('THEIR', code), code);
    expect((await w.call('GET', `/cases/search?caseNumber=${writeCaseNumber('MINE', code)}`, { as: owner })).body.data).toEqual([]);
    expect((await w.call('GET', `/portal/preview/${writeCaseNumber('MINE', code)}`, { as: owner })).status).toBe(404);
  });

  it('cannot be used to get fresh tries: changing the letters in front keeps the count', async () => {
    const firm = await w.firm('Guesser Target');
    const code = newCaseCode();
    await file(firm.id, writeCaseNumber('HPX', code), code);
    const statuses = [];
    for (const letters of ['AA', 'BB', 'CC', 'DD', 'EE', 'FF']) statuses.push((await w.call('POST', '/portal/verify', { body: { caseNumber: writeCaseNumber(letters, code), phoneLast4: '9999' }, from: '10.9.9.9' })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });
});

describe('"use our letters on existing files too"', () => {
  it('changes only this firm’s files, can be repeated and reversed, and is logged', async () => {
    const [firm, other] = [await w.firm('Switcher Advisory', { casePrefix: 'SWITCH' }), await w.firm('Bystander Advisory', { casePrefix: 'BY' })];
    const owner = await w.staff(firm, 'admin');
    const codes = [newCaseCode(), newCaseCode()];
    for (const code of codes) await file(firm.id, writeCaseNumber('HPX', code), code);
    const uncoded = newCaseCode();
    await file(firm.id, writeCaseNumber('HPX', uncoded)); // made by the previous release
    const oddId = `HPX-T-${crypto.randomUUID().slice(0, 6)}`; // like the test files in older databases
    const odd = await file(firm.id, oddId);
    const theirs = await file(other.id, writeCaseNumber('HPX', codes[0].split('').reverse().join('')), codes[0].split('').reverse().join(''));

    expect((await w.call('GET', '/firm/case-prefix', { as: owner })).body).toEqual({ casePrefix: 'SWITCH', others: 3 });
    expect((await w.call('POST', '/firm/case-prefix', { as: owner })).body).toEqual({ casePrefix: 'SWITCH', changed: 3 });
    expect((await w.call('POST', '/firm/case-prefix', { as: owner })).body).toEqual({ casePrefix: 'SWITCH', changed: 0 });
    const numbers = (await w.prisma.docCase.findMany({ where: { tenantId: firm.id } })).map((c) => c.caseNumber).sort();
    expect(numbers).toEqual([oddId, ...[...codes, uncoded].map((c) => writeCaseNumber('SWITCH', c))].sort());
    expect((await w.prisma.docCase.findUniqueOrThrow({ where: { id: theirs.id } })).caseNumber).toMatch(/^HPX-/);
    expect((await w.prisma.docCase.findUniqueOrThrow({ where: { id: odd.id } })).caseCode).toBeNull();
    expect(await w.prisma.auditLog.count({ where: { tenantId: firm.id, eventType: 'CASE_PREFIX_APPLIED' } })).toBe(1);

    await w.call('PATCH', '/firm', { as: owner, body: { casePrefix: 'BACK' } });
    expect((await w.call('POST', '/firm/case-prefix', { as: owner })).body.changed).toBe(3);
    expect((await w.call('POST', '/portal/verify', { body: { caseNumber: writeCaseNumber('HPX', codes[0]), phoneLast4: '2001' } })).status).toBe(200);
  });

  it('is only for those who manage the firm', async () => {
    const firm = await w.firm('Guarded Letters');
    const clerk = await w.staff(firm, ['doc:view', 'role:manage']);
    for (const method of ['GET', 'POST']) {
      expect((await w.call(method, '/firm/case-prefix', { as: clerk })).status).toBe(403);
      expect((await w.call(method, '/firm/case-prefix')).status).toBe(401);
    }
  });
});
