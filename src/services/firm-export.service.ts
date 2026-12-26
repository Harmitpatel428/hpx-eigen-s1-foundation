/** Data export in Settings: everything the firm entered, one CSV per list. The Recycle Bin and the uploaded documents are not in it. */
import { Prisma, PrismaClient } from '@prisma/client';
import { settle } from '../domain/billing';
import { buildAdditionalPhones } from '../routes/leads.router';
import { ResourceNotFoundError } from '../types/exceptions';
import { csvLine } from '../utils/csv';
import { resolveDocAssignee } from '../utils/doc-assignee.helper';
import { businessDay } from '../utils/follow-up.helper';
import { NEWEST_FIRST, pieceOf } from '../utils/piece.helper';
import { peopleOf } from './activity-log.service';
import { AuditService } from './audit.service';
import { nameOf, PERSON } from './client-line.service';
import type { Actor } from './firm.service';
import { shownBillingName } from './invoice.service';

/** 05/12/2026: the Indian calendar day, as everywhere in the CRM. */
const day = (at: Date | null) => (at ? businessDay(at).split('-').reverse().join('/') : null);
/** BANK_TRANSFER → Bank transfer; UPI stays UPI. */
const words = (value: string) => (/^(UPI|NEFT|RTGS|IMPS)$/.test(value) ? value : value[0] + value.slice(1).toLowerCase().replace(/_/g, ' '));

const LIVE = { deletedAt: null } as const;
const WHERE = {
  clients: (tenantId: string) => ({ tenantId, ...LIVE }),
  files: (tenantId: string) => ({ tenantId, ...LIVE, lead: LIVE }), // a file goes to the Recycle Bin with its client
  invoices: (tenantId: string) => ({ tenantId, ...LIVE }),
  payments: (tenantId: string) => ({ tenantId, ...LIVE, invoice: LIVE }),
};
export type ExportList = keyof typeof WHERE;
const isList = (list: string): list is ExportList => Object.keys(WHERE).includes(list);

/** The rows of a list in lines, a thousand at a time, so that a firm's whole history is never in memory as records. */
async function linesOf<T extends { id: string; createdAt: Date }>(find: (piece: { take: number; where: ReturnType<typeof pieceOf>['where'] }) => Promise<T[]>, line: (row: T) => unknown[]): Promise<string[]> {
  const lines: string[] = [];
  for (let after: T | undefined; ;) {
    const { take, where } = pieceOf({ limit: 999, after }), rows = await find({ take, where });
    for (const row of rows) lines.push(csvLine(line(row)));
    if (rows.length < take) return lines;
    after = rows[rows.length - 1];
  }
}

export class FirmExportService {
  constructor(private readonly db: PrismaClient) {}

  async counts(tenantId: string): Promise<Record<ExportList, number>> {
    const [clients, files, invoices, payments] = await Promise.all([
      this.db.lead.count({ where: WHERE.clients(tenantId) }), this.db.docCase.count({ where: WHERE.files(tenantId) }),
      this.db.invoice.count({ where: WHERE.invoices(tenantId) }), this.db.payment.count({ where: WHERE.payments(tenantId) }),
    ]);
    return { clients, files, invoices, payments };
  }

  // ponytail: the whole table is one string, about 30 MB for 100,000 clients; write it to the reply piece by piece if a firm gets there.
  async csv(who: Actor, list: string): Promise<string> {
    if (!isList(list)) throw new ResourceNotFoundError();
    const lines = await this[list](who.tenantId);
    await new AuditService(this.db).log({
      tenantId: who.tenantId, eventType: 'FIRM_EXPORTED', entityType: 'Tenant', entityId: who.tenantId, operation: 'READ',
      actorUserId: who.userId, actorIp: who.ip, actorUserAgent: who.userAgent, payload: { list, rows: lines.length - 1 },
    });
    return `\ufeff${lines.join('\r\n')}`; // the mark tells Excel that it is UTF-8
  }

  /** The columns of the export on the Clients page, under the same names, so that this table can be imported again too. */
  private async clients(tenantId: string): Promise<string[]> {
    const [people, fields] = await Promise.all([peopleOf(this.db, tenantId), this.db.leadFieldDef.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } })]);
    return [
      csvLine([
        'First Name', 'Last Name', 'Email', 'Phone', 'Company', 'Source', 'Stage', 'Priority', 'Expected Value', 'Expected Close Date', 'Follow-Up Date',
        'Country', 'State', 'City', 'Area', 'Postal Code', 'Full Address', 'Owner Name', 'Tags', 'Notes', 'Created Date', ...fields.map((f) => f.name), 'Additional Numbers',
      ]),
      ...await linesOf(({ take, where }) => this.db.lead.findMany({
        where: { AND: [where], ...WHERE.clients(tenantId) }, orderBy: NEWEST_FIRST, take,
        select: {
          id: true, createdAt: true, firstName: true, lastName: true, email: true, phone: true, company: true, source: true, stage: true, priority: true, expectedValue: true, expectedCloseDate: true,
          followUpDate: true, country: true, state: true, city: true, area: true, postalCode: true, freeformAddress: true, ownerId: true, notes: true, customFieldValues: true,
          tags: { select: { tag: { select: { name: true } } } }, leadNotes: { where: LIVE, orderBy: { createdAt: 'asc' }, select: { content: true } },
          contacts: { where: LIVE, select: { phone: true } }, phones: { select: { phoneOriginal: true } },
        },
      }), (l) => {
        const own = new Map((Array.isArray(l.customFieldValues) ? l.customFieldValues as { fieldId: string; value: string | null }[] : []).map((v) => [v.fieldId, v.value]));
        return [
          l.firstName, l.lastName, l.email, l.phone, l.company, l.source, l.stage, l.priority, l.expectedValue, day(l.expectedCloseDate), day(l.followUpDate),
          l.country, l.state, l.city, l.area, l.postalCode, l.freeformAddress, people.get(l.ownerId ?? ''), l.tags.map(({ tag }) => tag.name).join(', '),
          [l.notes, ...l.leadNotes.map((n) => n.content)].filter(Boolean).join('\n'), day(l.createdAt), ...fields.map((f) => own.get(f.id)), buildAdditionalPhones(l).join('; '),
        ];
      }),
    ];
  }

  private async files(tenantId: string): Promise<string[]> {
    const people = await peopleOf(this.db, tenantId);
    return [
      csvLine(['Case ID', 'Client', 'Stage', 'Opened', 'Accepted', 'Due Date', 'Handed to Process', 'Finished', 'Closed', 'Documentation', 'Process', 'Documents']),
      ...await linesOf(({ take, where }) => this.db.docCase.findMany({
        where: { AND: [where], ...WHERE.files(tenantId) }, orderBy: NEWEST_FIRST, take,
        select: {
          id: true, createdAt: true, caseNumber: true, status: true, processHandoffState: true, acceptedAt: true, dueDate: true, transferredAt: true, processCompletedAt: true, closedAt: true, assignedTo: true, processAssignedTo: true,
          lead: { select: { ...PERSON, ownerId: true } }, documents: { where: LIVE, orderBy: { displayOrder: 'asc' }, select: { name: true, status: true, isWaived: true } },
        },
      }), (f) => [
        f.caseNumber, nameOf(f.lead), f.processHandoffState === 'COMPLETED' ? 'Finished' : words(f.status), day(f.createdAt), day(f.acceptedAt), day(f.dueDate), day(f.transferredAt), day(f.processCompletedAt), day(f.closedAt),
        resolveDocAssignee(f.lead.ownerId, f.assignedTo, f.createdAt, people), people.get(f.processAssignedTo ?? ''),
        f.documents.map((d) => `${d.name}: ${d.isWaived ? 'Waived' : words(d.status)}`).join('; '),
      ]),
    ];
  }

  private async invoices(tenantId: string): Promise<string[]> {
    return [
      csvLine(['Number', 'Client', 'Date', 'Due Date', 'Amount', 'Discount', 'Other Charges', 'Tax %', 'Tax', 'Total', 'Received', 'Open', 'Status', 'Created Date']),
      ...await linesOf(({ take, where }) => this.db.invoice.findMany({
        where: { AND: [where], ...WHERE.invoices(tenantId) }, orderBy: NEWEST_FIRST, take,
        include: { payments: { where: LIVE, select: { amount: true, status: true } }, opportunity: { select: { lead: { select: PERSON } } } },
      }), (i) => {
        const { status, paidAmount, balance } = settle(i);
        return [
          i.invoiceNumber, shownBillingName(i) ?? nameOf(i.opportunity.lead), day(i.invoiceDate), day(i.dueDate), i.amount, i.discount, i.otherCharges, i.taxPercentage, i.taxAmount, i.totalAmount,
          paidAmount, status === 'CANCELLED' ? 0 : balance, words(status), day(i.createdAt),
        ];
      }),
    ];
  }

  private async payments(tenantId: string): Promise<string[]> {
    return [
      csvLine(['Date', 'Client', 'Invoice', 'Amount', 'Method', 'Reference', 'Bank', 'Cheque Number', 'Status', 'Received By', 'Notes']),
      ...await linesOf(({ take, where }) => this.db.payment.findMany({
        where: { AND: [where], ...WHERE.payments(tenantId) }, orderBy: NEWEST_FIRST, take,
        include: { invoice: { select: { invoiceNumber: true, billingName: true, opportunity: { select: { lead: { select: PERSON } } } } } },
      }), (p) => [
        day(p.paidAt ?? p.createdAt), shownBillingName(p.invoice) ?? nameOf(p.invoice.opportunity.lead), p.invoice.invoiceNumber, p.amount, words(p.method), p.referenceNumber, p.bankName, p.chequeNumber,
        words(p.status), p.receivedBy, p.notes,
      ]),
    ];
  }
}
