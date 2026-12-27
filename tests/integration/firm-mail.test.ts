/** Which firm a letter comes from, and what happens when it does not go out. Real app, real Postgres; only the mail service is replaced. */
import * as crypto from 'crypto';
import { openMailbox, openWorld, World } from '../helpers/world';

jest.setTimeout(30_000);
let w: World;
let box: ReturnType<typeof openMailbox>;
beforeAll(async () => { w = await openWorld(); box = openMailbox(); });
beforeEach(() => { box.sent = []; box.state = 'ok'; });
afterAll(async () => { box.close(); await w.close(); });

const contact = { contactEmail: 'office@v4ub.test', contactPhone: '+919825010001' };
async function file(tenantId: string) {
  const lead = await w.prisma.lead.create({ data: { tenantId, firstName: 'Asha', lastName: 'Verma', email: 'asha@client.test', stage: 'QUALIFIED' } });
  return w.prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: crypto.randomUUID(), status: 'ACTIVE' } });
}
const ask = (caseId: string, as: { token: string }) => w.call('POST', `/cases/${caseId}/mandate/send`, { as, body: { mandateType: 'Engagement letter' } });

describe('a mandate', () => {
  it('reaches the client from the firm, and the page after sending knows that it went out', async () => {
    const firm = await w.firm('V4UB Mail', contact);
    const res = await ask((await file(firm.id)).id, await w.staff(firm, 'admin'));
    expect(res.body.data.emailSent).toBe(true);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toMatchObject({ to: 'asha@client.test', from: '"V4UB Mail" <noreply@hpxeigen.com>', subject: 'V4UB Mail needs your Engagement letter', reply_to: 'office@v4ub.test' });
    expect(box.link(box.sent[0])).toContain(res.body.data.uploadToken);
  });

  it('says so when the letter did not go out, and still gives the link to copy', async () => {
    box.state = 'refuses';
    const firm = await w.firm('V4UB Mail Down', contact);
    const res = await ask((await file(firm.id)).id, await w.staff(firm, 'admin'));
    expect(res.status).toBeLessThan(300);
    expect(res.body.data).toMatchObject({ emailSent: false, uploadToken: expect.any(String) });
  });

  it('leads to the firm’s own web address when it has one, also after a refusal', async () => {
    const domain = `track.${crypto.randomUUID().slice(0, 8)}.test`;
    const firm = await w.firm('V4UB Own Domain', { ...contact, portalAddresses: { create: { value: domain } } });
    const owner = await w.staff(firm, 'admin');
    const { mandateRequestId } = (await ask((await file(firm.id)).id, owner)).body.data;
    await w.call('POST', `/mandate/${mandateRequestId}/regenerate-link`, { as: owner });
    await w.prisma.mandateRequest.updateMany({ where: { tenantId: firm.id, status: 'PENDING_UPLOAD' }, data: { status: 'REJECTED', rejectionReason: 'The signature is missing.' } });
    const last = await w.prisma.mandateRequest.findFirstOrThrow({ where: { tenantId: firm.id, status: 'REJECTED' } });
    expect((await w.call('POST', `/mandate/${last.id}/regenerate-link`, { as: owner })).body.data.emailSent).toBe(true);
    expect(box.sent.map((m) => m.subject)).toEqual(['V4UB Own Domain needs your Engagement letter', 'V4UB Own Domain needs your Engagement letter', 'Please send your Engagement letter again']);
    for (const letter of box.sent) expect(box.link(letter)).toMatch(new RegExp(`^https://${domain}/mandate/upload\\?token=`));
    expect(box.sent[2].text).toContain('Reason: The signature is missing.');
  });
});

describe('a firm whose name waits for a review', () => {
  it('can neither write to clients nor invite people, and is told why', async () => {
    const firm = await w.firm('State Bank of India', { nameHeldAt: new Date() });
    const owner = await w.staff(firm, 'admin');
    const role = await w.prisma.role.create({ data: { tenantId: firm.id, name: 'Clerk' } });
    for (const res of [await ask((await file(firm.id)).id, owner), await w.call('POST', '/users/invite', { as: owner, body: { email: 'ravi@v4ub.test', roleId: role.id } })]) {
      expect(res.status).toBe(422);
      expect(res.body.message).toMatch(/name is being reviewed/);
    }
    expect(box.sent).toEqual([]);
    expect(await w.prisma.mandateRequest.count({ where: { tenantId: firm.id } })).toBe(0);
    expect(await w.prisma.userInvitation.count({ where: { tenantId: firm.id } })).toBe(0);
  });
});

describe('a name that waits for a review', () => {
  const desk = 'desk@hpx.test', before = process.env.NAME_REVIEW_EMAIL;
  beforeEach(() => { process.env.NAME_REVIEW_EMAIL = desk; });
  afterAll(() => { if (before === undefined) delete process.env.NAME_REVIEW_EMAIL; else process.env.NAME_REVIEW_EMAIL = before; });
  const rename = async (firm: { id: string }, name: string) => (await w.call('PATCH', '/firm', { as: await w.staff(firm, 'admin'), body: { name } })).body;

  it('tells HPX Eigen, with everything needed to answer', async () => {
    const firm = await w.firm('Honest Desk', contact);
    await rename(firm, 'HPX Desk');
    const [letter] = await box.arrived();
    expect(letter).toMatchObject({ to: desk, from: '"HPX Eigen" <noreply@hpxeigen.com>', subject: 'A company name waits for your answer' });
    for (const words of ['HPX Desk', 'Honest Desk', firm.id, 'review-firm-names']) expect(letter!.text).toContain(words);
  });

  it('writes nothing for an ordinary name, for other changes, or when no address is set', async () => {
    const firm = await w.firm('Plain Desk');
    await rename(firm, 'Plainer Desk');
    delete process.env.NAME_REVIEW_EMAIL;
    expect((await rename(firm, 'HPX Plain')).pendingName).toBe('HPX Plain');
    await new Promise((r) => setTimeout(r, 200));
    expect(box.sent).toEqual([]);
  });

  it('cannot flood the desk, and a refused letter does not stop the firm from saving', async () => {
    const firm = await w.firm('Busy Desk');
    for (const name of ['HPX One', 'HPX Two', 'HPX Three', 'HPX Four', 'HPX Five']) await rename(firm, name);
    await new Promise((r) => setTimeout(r, 300));
    expect(box.sent).toHaveLength(3);
    box.state = 'refuses';
    expect((await rename(await w.firm('Down Desk'), 'HPX Down')).pendingName).toBe('HPX Down');
  });
});

describe('letters to staff', () => {
  it('an invitation comes from the firm, and is marked as failed when the mail service refuses it', async () => {
    const firm = await w.firm('V4UB Invites', contact);
    const owner = await w.staff(firm, 'admin');
    const role = await w.prisma.role.create({ data: { tenantId: firm.id, name: 'Clerk' } });
    const invite = (email: string) => w.call('POST', '/users/invite', { as: owner, body: { email, roleId: role.id } });
    expect((await invite('ravi@v4ub.test')).body.emailStatus).toBe('SENT');
    expect(box.sent[0]).toMatchObject({ to: 'ravi@v4ub.test', subject: 'Join V4UB Invites', from: '"V4UB Invites" <noreply@hpxeigen.com>' });
    box.state = 'refuses';
    expect((await invite('meena@v4ub.test')).body.emailStatus).toBe('FAILED');
  });

  it('a password reset names the firm', async () => {
    const firm = await w.firm('V4UB Resets', contact);
    const clerk = await w.staff(firm, []);
    await w.call('POST', '/auth/forgot-password', { body: { email: clerk.email } });
    expect((await box.arrived()).map((m) => [m.to, m.from])).toEqual([[clerk.email, '"V4UB Resets" <noreply@hpxeigen.com>']]);
  });
});
