/** What the page behind an upload link is told: whose it is, what is asked for, and whether it can still be sent. Real app, real Postgres. */
import * as crypto from 'crypto';
import { DocCaseStatus, MandateRequestStatus, Prisma } from '@prisma/client';
import { openWorld, World } from '../helpers/world';
import { hashUploadToken } from '../../src/domain/mandate';
import { newCaseCode, writeCaseNumber } from '../../src/domain/caseNumber';

jest.setTimeout(30_000);
let w: World;
let v4ub: { id: string };
beforeAll(async () => { w = await openWorld(); v4ub = await w.firm('V4UB Solutions', { contactPhone: '+919825010001', brandColor: '#0F5B4F' }); }, 30_000);
afterAll(async () => { await w.close(); }, 30_000);

const DAY = 86_400_000;
async function link(firm: { id: string }, request: Partial<Prisma.MandateRequestUncheckedCreateInput> = {}, docCase: Partial<Prisma.DocCaseUncheckedCreateInput> = {}) {
  const token = crypto.randomUUID();
  const lead = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'Meera', lastName: 'Shah', email: `meera-${token}@client.test` } });
  const { id: caseId } = await w.prisma.docCase.create({ data: { tenantId: firm.id, leadId: lead.id, caseNumber: writeCaseNumber('V4UB', newCaseCode()), status: DocCaseStatus.ACTIVE, createdBy: crypto.randomUUID(), ...docCase } });
  await w.prisma.mandateRequest.create({ data: { tenantId: firm.id, caseId, mandateType: 'Letter of Authority', uploadTokenHash: hashUploadToken(token), tokenExpiresAt: new Date(Date.now() + 7 * DAY), sentByUserId: crypto.randomUUID(), ...request } });
  return token;
}
const open = (token: unknown) => w.call('POST', '/mandate/upload-page', { body: { token } });

it('names the firm, the document and the last day, and nothing about the client or the file', async () => {
  const until = new Date(Date.now() + 7 * DAY);
  const { status, body } = await open(await link(v4ub, { tokenExpiresAt: until }));
  expect([status, body]).toEqual([200, { success: true, data: {
    firm: { name: 'V4UB Solutions', color: '#0F5B4F', logoUrl: null, casePrefix: expect.any(String), open: true, language: 'en', welcome: null, contact: { email: null, phone: '+919825010001', address: null } },
    document: 'Letter of Authority', state: 'OPEN', until: until.toISOString(),
  } }]);
});

it.each([
  ['UPLOADED', {}, {}, 'RECEIVED'],
  ['VERIFIED', {}, {}, 'RECEIVED'],
  ['EXPIRED', {}, {}, 'EXPIRED'],
  ['PENDING_UPLOAD', { tokenExpiresAt: new Date(Date.now() - 1000) }, {}, 'EXPIRED'],
  ['REJECTED', {}, {}, 'OVER'],
  ['SUPERSEDED', {}, {}, 'OVER'],
  ['PENDING_UPLOAD', {}, { status: DocCaseStatus.CLOSED }, 'OVER'],
  ['PENDING_UPLOAD', {}, { status: DocCaseStatus.CANCELLED }, 'OVER'],
  ['PENDING_UPLOAD', {}, { deletedAt: new Date() }, 'OVER'],
  ['VERIFIED', {}, { status: DocCaseStatus.CLOSED }, 'RECEIVED'],
])('a request that is %s %o in a file %o is %s', async (status, request, docCase, state) => {
  expect((await open(await link(v4ub, { status: status as MandateRequestStatus, ...request }, docCase))).body.data.state).toBe(state);
});

it('says the same for a link that never existed and for something that is no link', async () => {
  for (const token of [crypto.randomUUID(), 'x', '', null, undefined, 7, ['a'], { a: 1 }, "' OR 1=1 --", 'a'.repeat(100_000)]) {
    const { status, body } = await open(token);
    expect([status, body]).toEqual([404, { code: 'NOT_FOUND', message: 'Resource not found.' }]);
  }
});

it('belongs to the firm that sent the link', async () => {
  const saral = await w.firm('Saral Filings');
  const [ours, theirs] = [await link(v4ub), await link(saral)];
  expect([(await open(ours)).body.data.firm.name, (await open(theirs)).body.data.firm.name]).toEqual(['V4UB Solutions', 'Saral Filings']);
});

it('changes nothing, however often it is opened, and has a limit of its own', async () => {
  const token = await link(v4ub), uploadTokenHash = hashUploadToken(token);
  const rows = async () => [await w.prisma.mandateRequest.findUnique({ where: { uploadTokenHash } }), await w.prisma.auditLog.count({ where: { tenantId: v4ub.id } })];
  const before = await rows();
  const replies = await Promise.all(Array.from({ length: 61 }, () => open(token)));
  expect(replies.map((r) => r.status).sort()).toEqual([...Array(60).fill(200), 429]);
  expect(await rows()).toEqual(before);
  expect((await open(await link(v4ub))).status).toBe(200); // another client's link is not affected
});
