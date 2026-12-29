/**
 * The two file lists: each file's own counts in Documentation, and whom a Process search finds.
 * Both ask the database in steps, so the steps must add up to the same answer.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { DocCaseStatus, PrismaClient, ProcessHandoffState } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DocumentationService } from '../../src/services/documentation.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';

const prisma = new PrismaClient();
const firm = randomUUID(), otherFirm = randomUUID(), person = randomUUID(), ctx = { tenantId: firm, userId: person };

async function file(tenantId: string, lead: { firstName: string; lastName?: string; company?: string; deletedAt?: Date }) {
  const { id: leadId } = await prisma.lead.create({ data: { tenantId, lastName: 'Shah', ...lead } });
  const { id } = await prisma.docCase.create({ data: {
    tenantId, leadId, createdBy: person, caseNumber: `T-${randomUUID().slice(0, 12)}`, status: DocCaseStatus.PENDING_PROCESS_REVIEW,
    processHandoffState: ProcessHandoffState.PENDING_REVIEW,
  } });
  return id;
}

let full: string, empty: string, deleted: string;

beforeAll(async () => {
  for (const id of [firm, otherFirm]) await prisma.tenant.create({ data: { id, name: `lists-${id.slice(0, 8)}` } });
  await prisma.user.create({ data: { id: person, tenantId: firm, email: `${person}@test.invalid`, password: 'x' } });
  full = await file(firm, { firstName: 'Zubin', company: 'Marigold Traders' });
  empty = await file(firm, { firstName: 'Asha', lastName: 'Marigoldwala' });
  deleted = await file(firm, { firstName: 'MARIGOLD', deletedAt: new Date() });
  await file(otherFirm, { firstName: 'Marigold' });
  const at = { tenantId: firm, caseId: full };
  await prisma.docCaseDocument.createMany({ data: ['PAN', 'GST', 'Bank'].map(name => ({ ...at, name })) });
  await prisma.docCaseNote.createMany({ data: ['a', 'b'].map(content => ({ ...at, content, createdBy: person })) });
  await prisma.docReminder.create({ data: { ...at, reminderDate: new Date(), createdBy: person } });
}, 30_000);

afterAll(async () => {
  for (const tenantId of [firm, otherFirm]) {
    await prisma.docCase.deleteMany({ where: { tenantId } });
    await prisma.lead.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }
  await prisma.$disconnect();
}, 60_000);

const found = async (search: string, restrictToUserId?: string) => {
  const { cases, counts } = await new ProcessHandoffService(prisma).listCasesForProcess(ctx, { search, restrictToUserId });
  return { ids: cases.map(c => c.id).sort(), incoming: counts.incoming };
};

describe('the file lists', () => {
  it('count the documents, notes and reminders of each file by itself', async () => {
    const { data } = await new DocumentationService(prisma).listCases(ctx);
    const countOf = (id: string) => data.find(c => c.id === id)?._count;
    expect(countOf(full)).toEqual({ documents: 3, caseNotes: 2, reminders: 1 });
    expect(countOf(empty)).toEqual({ documents: 0, caseNotes: 0, reminders: 0 });
  });

  it('find a Process file by first name, last name or company, also after its client was deleted, and never another firm\'s', async () => {
    expect(await found('marigold')).toEqual({ ids: [full, empty, deleted].sort(), incoming: 3 });
    expect(await found('ma')).toEqual({ ids: [full, empty, deleted].sort(), incoming: 3 }); // under three letters
    expect(await found('nobody at all')).toEqual({ ids: [], incoming: 0 });
  });

  it('keep a search inside the files the person may see', async () => {
    expect(await found('marigold', person)).toEqual({ ids: [], incoming: 0 });
  });

  it('find the same files when a search fits thousands of clients', async () => {
    await prisma.lead.createMany({ data: Array.from({ length: 2001 }, () => ({ tenantId: firm, firstName: 'Marigold', lastName: 'Shah' })) });
    expect(await found('marigold')).toEqual({ ids: [full, empty, deleted].sort(), incoming: 3 });
  }, 60_000);
});
