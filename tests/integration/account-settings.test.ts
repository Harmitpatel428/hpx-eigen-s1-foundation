/** What the account menu and Settings show about the firm: devices, the activity log, the data export. Real app, real Postgres. */
import * as fs from 'fs';
import * as path from 'path';
import { openWorld, Person, World } from '../helpers/world';
import { KINDS } from '../../src/services/activity-log.service';

jest.setTimeout(30_000);
let w: World;
beforeAll(async () => { w = await openWorld(); }, 30_000);
afterAll(async () => { await w.close(); }, 30_000);

type Entry = { id: string; eventType: string; who: string | null; about: string | null; createdAt: string };
let clock = Date.parse('2026-12-01T10:00:00Z');
/** One line of the log, each a minute after the last. */
const note = (firm: { id: string }, eventType: string, entityType: string, entityId: string, actorUserId: string | null, payload = {}) => w.prisma.auditLog.create({
  data: { tenantId: firm.id, eventType, entityType, entityId, actorUserId, operation: 'UPDATE', payload, currentHash: `${clock}`.padEnd(64, '0'), createdAt: new Date(clock += 60_000) },
});
const log = async (as: Person, query = '') => (await w.call('GET', `/audit-logs?limit=50${query}`, { as })).body as { data: Entry[]; next: string | null; people: { id: string; name: string }[] };
const client = (firm: { id: string }, company: string, more = {}) => w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'Ravi', lastName: 'Shah', company, ...more } });
const file = (firm: { id: string }, leadId: string, more = {}) => w.prisma.docCase.create({ data: { tenantId: firm.id, leadId, createdBy: leadId, caseNumber: `T-${leadId.slice(0, 13).toUpperCase()}`, ...more } });

describe('signed-in devices', () => {
  it('say which browser it is, and only to their owner', async () => {
    const firm = await w.firm('Device Advisers'), asha = await w.staff(firm, []), other = await w.staff(firm, 'admin');
    await w.prisma.session.updateMany({ where: { id: asha.sessionId }, data: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0' } });
    const { body } = await w.call('GET', '/sessions', { as: asha });
    expect(body).toEqual([expect.objectContaining({ id: asha.sessionId, isCurrent: true, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0' })]);
    expect(JSON.stringify(body)).not.toMatch(/refreshTokenHash|ipAddress/);
    expect((await w.call('DELETE', `/sessions/${asha.sessionId}`, { as: other })).status).toBe(404);
    expect((await w.call('GET', '/sessions', { as: asha })).status).toBe(200);
  });
});

describe('activity log', () => {
  it('names who did it and whom it is about, whatever kind of record that is', async () => {
    const firm = await w.firm('Logbook Advisers'), owner = await w.staff(firm, 'admin'), rohan = await w.staff(firm, [], { firstName: 'Rohan', lastName: 'Desai' });
    const indus = await client(firm, 'Indus Motors'), binned = await client(firm, 'Binned Traders', { deletedAt: new Date() }), noCompany = await client(firm, ' ');
    const docCase = await file(firm, indus.id);
    const paper = await w.prisma.docCaseDocument.create({ data: { tenantId: firm.id, caseId: docCase.id, name: 'PAN card' } });
    const deal = await w.prisma.opportunity.create({ data: { tenantId: firm.id, leadId: indus.id, ownerId: owner.id, title: 'Loan', value: 1 } });
    const invoice = await w.prisma.invoice.create({ data: { tenantId: firm.id, opportunityId: deal.id, invoiceNumber: 'INV-000002', amount: 100, totalAmount: 118 } });
    const payment = await w.prisma.payment.create({ data: { tenantId: firm.id, invoiceId: invoice.id, amount: 50 } });
    const role = await w.prisma.role.create({ data: { tenantId: firm.id, name: 'Cashier' } });
    const invited = await w.prisma.userInvitation.create({ data: { tenantId: firm.id, email: 'pooja@firm.test', roleId: role.id, token: `t-${firm.id}`, expiresAt: new Date(), invitedBy: owner.id } });
    const lines: [string, string, string, string | null, object?][] = [
      ['LEAD_CREATED', 'Lead', indus.id, 'Indus Motors'], ['LEAD_DELETED', 'Lead', binned.id, 'Binned Traders'], ['LEAD_UPDATED', 'Lead', noCompany.id, 'Ravi Shah'],
      ['LEADS_BULK_ASSIGNED', 'Lead', 'bulk:12', '12 clients'], ['LEADS_BULK_DELETED', 'Lead', 'bulk:1', '1 client'],
      ['LEAD_PERMANENTLY_DELETED', 'Lead', firm.id, 'Gone Person', { firstName: 'Gone', lastName: 'Person' }],
      ['HANDOFF_CREATED', 'DocCase', docCase.id, 'Indus Motors'], ['PROCESS_CASE_COMPLETED', 'DocCase', docCase.id, docCase.caseNumber, { caseNumber: docCase.caseNumber }], ['CASE_FIELD_VALUES_UPDATED', 'CaseFieldValue', docCase.id, 'Indus Motors'],
      ['DOC_DOCUMENT_STATUS_CHANGED', 'DocCaseDocument', paper.id, 'Indus Motors'], ['OPPORTUNITY_UPDATED', 'Opportunity', deal.id, 'Indus Motors'],
      ['INVOICE_CREATED', 'INVOICE', invoice.id, 'INV-000002'], ['PAYMENT_CREATED', 'PAYMENT', payment.id, 'INV-000002'],
      ['INVITATION_CREATED', 'UserInvitation', invited.id, 'pooja@firm.test'], ['USER_SUSPENDED', 'User', rohan.id, 'Rohan Desai'], ['PASSWORD_CHANGED', 'User', owner.id, null],
      ['UserRoleAssigned', 'UserRole', `${rohan.id}:${role.id}`, 'Rohan Desai'], ['role_assigned', 'UserRole', `${rohan.id}_${role.id}`, 'Rohan Desai'], ['RoleCreated', 'Role', role.id, 'Cashier'],
      ['FIRM_RENAMED', 'Tenant', firm.id, 'New Name', { from: 'Old', to: 'New Name' }], ['FIRM_EXPORTED', 'Tenant', firm.id, 'clients', { list: 'clients' }], ['FIRM_UPDATED', 'Tenant', firm.id, null],
      ['USER_LOGIN', 'Session', owner.sessionId, null], ['SOMETHING_NEW', 'NotKnownYet', 'not-a-uuid', null],
    ];
    for (const [eventType, entityType, id, , payload] of lines) await note(firm, eventType, entityType, id, owner.id, payload);
    await note(firm, 'MANDATE_EXPIRED', 'DocCase', docCase.id, null);
    await note(firm, 'LEAD_UPDATED', 'Lead', indus.id, firm.id); // an account that is no longer there
    await note(firm, 'TOKEN_REFRESHED', 'Session', owner.sessionId, owner.id); // the browser's doing, not a person's
    const { data, next, people } = await log(owner);
    expect(data.map((e) => [e.eventType, e.who, e.about])).toEqual([
      ...lines.map(([eventType, , , about]) => [eventType, 'Asha Rao', about]), ['MANDATE_EXPIRED', null, 'Indus Motors'], ['LEAD_UPDATED', 'A deleted account', 'Indus Motors'],
    ].reverse());
    expect(next).toBeNull();
    expect(people).toEqual([{ id: owner.id, name: 'Asha Rao' }, { id: rohan.id, name: 'Rohan Desai' }]);
    expect(Object.keys(data[0]!).sort()).toEqual(['about', 'createdAt', 'eventType', 'id', 'who']);
  });

  it('comes in pieces that neither repeat nor skip a line while new ones are written', async () => {
    const firm = await w.firm('Piecewise Advisers'), owner = await w.staff(firm, 'admin');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.unshift((await note(firm, 'FIRM_UPDATED', 'Tenant', firm.id, owner.id)).id);
    const first = (await w.call('GET', '/audit-logs?limit=2', { as: owner })).body;
    await note(firm, 'FIRM_UPDATED', 'Tenant', firm.id, owner.id);
    const second = (await w.call('GET', `/audit-logs?limit=2&after=${encodeURIComponent(first.next)}`, { as: owner })).body;
    const third = (await w.call('GET', `/audit-logs?limit=2&after=${encodeURIComponent(second.next)}`, { as: owner })).body;
    expect([...first.data, ...second.data, ...third.data].map((e: Entry) => e.id)).toEqual(ids);
    expect(third.next).toBeNull();
  });

  it('can be narrowed to a person and to a kind of record', async () => {
    const firm = await w.firm('Filter Advisers'), owner = await w.staff(firm, 'admin'), rohan = await w.staff(firm, []);
    await note(firm, 'USER_LOGIN', 'Session', rohan.sessionId, rohan.id);
    await note(firm, 'INVOICE_CREATED', 'INVOICE', firm.id, owner.id);
    await note(firm, 'FIRM_UPDATED', 'Tenant', firm.id, owner.id);
    const seen = async (query: string) => (await log(owner, query)).data.map((e) => e.eventType);
    expect(await seen(`&actorUserId=${rohan.id}`)).toEqual(['USER_LOGIN']);
    expect(await seen('&kind=money')).toEqual(['INVOICE_CREATED']);
    expect(await seen('&kind=firm')).toEqual(['FIRM_UPDATED']);
    expect(await seen(`&kind=money&actorUserId=${rohan.id}`)).toEqual([]);
    for (const query of ['kind=other', 'kind=constructor', 'actorUserId=x', 'limit=0', 'after=x', 'kind=firm&kind=money']) {
      expect([query, (await w.call('GET', `/audit-logs?${query}`, { as: owner })).status]).toEqual([query, 400]);
    }
  });

  it('is closed without audit:view and never shows another firm, not even a name behind a foreign id', async () => {
    const mine = await w.firm('Own Advisers'), theirs = await w.firm('Foreign Advisers');
    const owner = await w.staff(mine, 'admin'), stranger = await w.staff(theirs, 'admin', { firstName: 'Secret', lastName: 'Person' }), lead = await client(theirs, 'Secret Client');
    await note(theirs, 'LEAD_CREATED', 'Lead', lead.id, stranger.id);
    await note(mine, 'LEAD_CREATED', 'Lead', lead.id, stranger.id);
    const reply = await log(owner);
    expect(reply.data.map((e) => [e.who, e.about])).toEqual([['A deleted account', null]]);
    expect(JSON.stringify(reply)).not.toContain('Secret');
    expect((await log(owner, `&actorUserId=${stranger.id}`)).data).toHaveLength(1);
    expect((await w.call('GET', '/audit-logs', { as: await w.staff(mine, ['lead:view']) })).status).toBe(403);
    expect((await w.call('GET', '/audit-logs')).status).toBe(401);
  });

  it('has a kind for every record the server writes about', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const source = files(path.join(__dirname, '../../src')).map((name) => fs.readFileSync(name, 'utf8')).join('\n');
    const written = [...source.matchAll(/entityType: *'(\w+)'|auditRow\(\s*ctx,\s*[^,]+,\s*'(\w+)'/g)].map((m) => m[1] ?? m[2]!);
    expect(written.length).toBeGreaterThan(80);
    expect([...new Set(written)].filter((type) => !Object.values(KINDS).flat().includes(type))).toEqual([]);
  });
});

/** Rows of a CSV reply, read as a spreadsheet would. */
function table(text: string): Record<string, string>[] {
  expect(text.charCodeAt(0)).toBe(0xfeff); // without it Excel garbles Hindi
  const rows = [[]] as string[][];
  for (const m of text.slice(1).matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|$)/g)) {
    rows[rows.length - 1]!.push(m[1]?.replace(/""/g, '"') ?? m[2] ?? '');
    if (m[3] === '') break;
    if (m[3] === '\r\n') rows.push([]);
  }
  const [head, ...body] = rows;
  return body.map((row) => { expect(row).toHaveLength(head!.length); return Object.fromEntries(head!.map((name, i) => [name, row[i]!])); });
}

describe('data export', () => {
  const get = async (as: Person, list: string) => {
    const reply = await w.call('GET', `/firm/export/${list}`, { as });
    expect([list, reply.status]).toEqual([list, 200]);
    // fetch drops the mark at the start of a text; the bytes still have it
    return table(`\ufeff${reply.text.replace(/^\ufeff/, '')}`);
  };

  it('gives each list with the firm\'s own fields, money to the paisa and nothing from the Recycle Bin', async () => {
    const firm = await w.firm('Export Advisers'), owner = await w.staff(firm, 'admin'), rohan = await w.staff(firm, [], { firstName: 'Rohan', lastName: 'Desai' });
    const field = await w.prisma.leadFieldDef.create({ data: { tenantId: firm.id, name: 'GST number', key: 'gst', type: 'text' } });
    const indus = await client(firm, 'इंडस, "Motors"', {
      phone: '+919825010001', email: 'a@b.test', stage: 'FOLLOW_UP', followUpDate: new Date('2026-12-30T00:00:00Z'), ownerId: rohan.id, expectedValue: '1250000.50',
      customFieldValues: [{ fieldId: field.id, value: '24ABCDE' }], createdAt: new Date('2026-12-05T20:00:00Z'),
    });
    await w.prisma.leadNote.createMany({ data: [{ tenantId: firm.id, leadId: indus.id, authorId: owner.id, content: 'First\nline' }, { tenantId: firm.id, leadId: indus.id, authorId: owner.id, content: 'thrown away', deletedAt: new Date() }] });
    const binned = await client(firm, 'Binned Traders', { deletedAt: new Date() });
    const docCase = await file(firm, indus.id, { status: 'TRANSFERRED_TO_PROCESS', processAssignedTo: owner.id, dueDate: new Date('2027-01-15T00:00:00Z') });
    await file(firm, binned.id);
    const done = await file(firm, (await client(firm, 'Done Traders', { createdAt: new Date('2026-12-01') })).id, { status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED', createdAt: new Date('2026-12-02') });
    await w.prisma.docCaseDocument.createMany({ data: [
      { tenantId: firm.id, caseId: docCase.id, name: 'PAN card', status: 'APPROVED', displayOrder: 1 }, { tenantId: firm.id, caseId: docCase.id, name: 'Rent deed', isWaived: true, displayOrder: 2 },
      { tenantId: firm.id, caseId: docCase.id, name: 'Old paper', deletedAt: new Date() },
    ] });
    const deal = await w.prisma.opportunity.create({ data: { tenantId: firm.id, leadId: indus.id, ownerId: owner.id, title: 'Loan', value: 1 } });
    const bill = (more: object) => w.prisma.invoice.create({ data: { tenantId: firm.id, opportunityId: deal.id, amount: '100.10', taxPercentage: 18, taxAmount: '18.02', totalAmount: '118.12', status: 'SENT', invoiceDate: new Date('2026-12-10T00:00:00Z'), ...more } });
    const invoice = await bill({ invoiceNumber: 'INV-1' });
    await bill({ invoiceNumber: 'INV-2', status: 'CANCELLED' }); await bill({ invoiceNumber: 'INV-3', deletedAt: new Date() });
    await w.prisma.payment.createMany({ data: [
      { tenantId: firm.id, invoiceId: invoice.id, amount: '50.05', status: 'RECEIVED', method: 'BANK_TRANSFER', paidAt: new Date('2026-12-11T00:00:00Z'), referenceNumber: '=1+1' },
      { tenantId: firm.id, invoiceId: invoice.id, amount: 1, status: 'PENDING', method: 'UPI', createdAt: new Date('2026-12-01') },
      { tenantId: firm.id, invoiceId: invoice.id, amount: 5, deletedAt: new Date() },
    ] });

    const clients = await get(owner, 'clients');
    expect(clients).toEqual([expect.objectContaining({
      'First Name': 'Ravi', 'Last Name': 'Shah', Company: 'इंडस, "Motors"', Phone: "'+919825010001", Email: 'a@b.test', Stage: 'FOLLOW_UP', 'Follow-Up Date': '30/12/2026',
      'Expected Value': '1250000.5', 'Owner Name': 'Rohan Desai', Notes: 'First\nline', 'Created Date': '06/12/2026', 'GST number': '24ABCDE',
    }), expect.objectContaining({ Company: 'Done Traders', Phone: '', 'Follow-Up Date': '', 'GST number': '' })]);
    expect(await get(owner, 'files')).toEqual([expect.objectContaining({
      'Case ID': docCase.caseNumber, Client: 'इंडस, "Motors"', Stage: 'Transferred to process', 'Due Date': '15/01/2027', Documentation: 'Rohan Desai', Process: 'Asha Rao', Documents: 'PAN card: Approved; Rent deed: Waived',
    }), expect.objectContaining({ 'Case ID': done.caseNumber, Stage: 'Finished', Documents: '' })]);
    expect((await get(owner, 'invoices')).sort((a, b) => (a.Number! < b.Number! ? -1 : 1))).toEqual([
      expect.objectContaining({ Number: 'INV-1', Client: 'इंडस, "Motors"', Date: '10/12/2026', Tax: '18.02', Total: '118.12', Received: '50.05', Open: '68.07', Status: 'Partially paid' }),
      expect.objectContaining({ Number: 'INV-2', Open: '0', Status: 'Cancelled' }),
    ]);
    expect(await get(owner, 'payments')).toEqual([expect.objectContaining({ Date: '11/12/2026', Client: 'इंडस, "Motors"', Invoice: 'INV-1', Amount: '50.05', Method: 'Bank transfer', Reference: "'=1+1", Status: 'Received' }), expect.objectContaining({ Amount: '1', Method: 'UPI', Status: 'Pending', Date: '01/12/2026' })]);
    expect((await w.call('GET', '/firm/export', { as: owner })).body).toEqual({ clients: 2, files: 2, invoices: 2, payments: 2 });
  });

  it('turns no cell into a formula, also not a heading', async () => {
    const firm = await w.firm('Formula Advisers'), owner = await w.staff(firm, 'admin');
    await w.prisma.leadFieldDef.create({ data: { tenantId: firm.id, name: '=HYPERLINK("http://evil")', key: 'x', type: 'text' } });
    for (const start of ['=', '+', '-', '@', '\t', '\r', '\n=', ' =', '＝']) await client(firm, `${start}cmd|' /C calc'!A0`, { lastName: `${start}SUM(1)` });
    const { text } = await w.call('GET', '/firm/export/clients', { as: owner });
    for (const row of table(`\ufeff${text.replace(/^\ufeff/, '')}`)) for (const cell of Object.entries(row).flat()) expect(cell).not.toMatch(/^\s*[=+\-@＝＋－＠]/);
  });

  it('writes every download into the log, with the name of the list', async () => {
    const firm = await w.firm('Traceable Advisers'), owner = await w.staff(firm, 'admin');
    await get(owner, 'payments');
    const [entry] = (await log(owner)).data;
    expect([entry!.eventType, entry!.who, entry!.about]).toEqual(['FIRM_EXPORTED', 'Asha Rao', 'payments']);
  });

  it('is closed without firm:export, and holds no other firm\'s rows', async () => {
    const mine = await w.firm('Closed Advisers'), theirs = await w.firm('Neighbour Advisers');
    await client(theirs, 'Secret Client');
    const owner = await w.staff(mine, 'admin'), clerk = await w.staff(mine, ['firm:manage', 'audit:view', 'lead:view', 'invoice:view']);
    for (const path of ['/firm/export', '/firm/export/clients']) {
      expect([path, (await w.call('GET', path, { as: clerk })).status, (await w.call('GET', path)).status]).toEqual([path, 403, 401]);
    }
    expect(await get(owner, 'clients')).toEqual([]);
    for (const list of ['users', 'constructor', '__proto__', 'clients.csv']) expect([list, (await w.call('GET', `/firm/export/${list}`, { as: owner })).status]).toEqual([list, 404]);
    expect((await w.prisma.auditLog.findMany({ where: { tenantId: mine.id, eventType: 'FIRM_EXPORTED' } })).length).toBe(1);
  });

  it('loses no client of a firm with several thousand', async () => {
    const firm = await w.firm('Big Advisers'), owner = await w.staff(firm, 'admin');
    await w.prisma.lead.createMany({ data: Array.from({ length: 2_345 }, (_, i) => ({ tenantId: firm.id, firstName: 'C', lastName: `${i}`, createdAt: new Date('2026-12-01') })) });
    expect(new Set((await get(owner, 'clients')).map((row) => row['Last Name'])).size).toBe(2_345);
  });
});
