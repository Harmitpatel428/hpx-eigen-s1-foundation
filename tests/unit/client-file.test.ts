/** What a client reads about their file, from what the CRM really recorded. */
import { describe, expect, it } from '@jest/globals';
import { clientFile, type FileRow, type Shows } from '../../src/domain/client-file';

const at = (day: string) => new Date(`${day}T06:00:00Z`);
const NOW = at('2026-12-24');
const shows: Shows = { showExpected: true, showDocuments: true, showUpdates: true };
const row: FileRow = {
  caseNumber: 'V4UB-7K3M-92QD', dueDate: at('2027-01-12'), timeline: null,
  documents: [], caseNotes: [], mandateRequests: [],
};
const file = (stands: string, more: Partial<FileRow> = {}, moves: [string, string][] = [['2026-12-12', 'INCOMING']], sees: Partial<Shows> = {}) =>
  clientFile({ ...row, ...more }, stands, moves.map(([day, to]) => ({ at: at(day), to })), { ...shows, ...sees }, NOW);
const doc = (name: string, status: string, clientVisible = true) => ({ name, status, clientVisible });

describe('where the file is', () => {
  it.each([
    ['INCOMING', 'ARRIVED', 1], ['ACTIVE', 'IN_REVIEW', 1], ['DOCUMENTATION_READY', 'VERIFIED', 3],
    ['PENDING_PROCESS_REVIEW', 'VERIFIED', 3], // handed over, but nobody works on it yet
    ['TRANSFERRED_TO_PROCESS', 'PROCESSING', 3], ['RETURNED_TO_DOCUMENTATION', 'BACK', 1], ['RETURNED', 'BACK', 1], ['COMPLETED', 'COMPLETED', 5],
  ])('%s reads as %s with %i finished stages', (stands, state, done) => {
    expect(file(stands)).toMatchObject({ caseNumber: 'V4UB-7K3M-92QD', state, done });
  });
});

describe('the dated history', () => {
  const steps = (...args: Parameters<typeof file>) => file(...args).history.map(({ at: when, step }) => `${when.slice(0, 10)} ${step}`);

  it('has each move on the day it was recorded', () => {
    expect(steps('COMPLETED', {}, [['2026-11-01', 'INCOMING'], ['2026-11-03', 'ACTIVE'], ['2026-11-10', 'DOCUMENTATION_READY'], ['2026-11-11', 'PENDING_PROCESS_REVIEW'], ['2026-11-12', 'TRANSFERRED_TO_PROCESS'], ['2026-12-20', 'COMPLETED']]))
      .toEqual(['2026-11-01 RECEIVED', '2026-11-03 IN_REVIEW', '2026-11-10 VERIFIED', '2026-11-12 PROCESSING', '2026-12-20 COMPLETED']);
  });

  it('takes the handover as the day the documents were verified, when that day itself was not recorded', () => {
    expect(steps('PENDING_PROCESS_REVIEW', {}, [['2026-11-01', 'INCOMING'], ['2026-11-03', 'ACTIVE'], ['2026-11-11', 'PENDING_PROCESS_REVIEW']]))
      .toEqual(['2026-11-01 RECEIVED', '2026-11-03 IN_REVIEW', '2026-11-11 VERIFIED']);
  });

  it('says that a file went back, and lists the second round too', () => {
    expect(steps('TRANSFERRED_TO_PROCESS', {}, [['2026-11-01', 'INCOMING'], ['2026-11-03', 'ACTIVE'], ['2026-11-11', 'PENDING_PROCESS_REVIEW'], ['2026-11-13', 'RETURNED_TO_DOCUMENTATION'], ['2026-11-20', 'PENDING_PROCESS_REVIEW'], ['2026-11-21', 'TRANSFERRED_TO_PROCESS']]))
      .toEqual(['2026-11-01 RECEIVED', '2026-11-03 IN_REVIEW', '2026-11-11 VERIFIED', '2026-11-13 BACK', '2026-11-20 VERIFIED', '2026-11-21 PROCESSING']);
  });

  it('counts a file as received once, however often it travels between departments', () => {
    expect(steps('INCOMING', {}, [['2026-11-01', 'INCOMING'], ['2026-11-02', 'RETURNED'], ['2026-11-04', 'INCOMING'], ['2026-11-05', 'INCOMING']]))
      .toEqual(['2026-11-01 RECEIVED', '2026-11-02 BACK']);
  });

  it('always starts with the day the file arrived, also for one opened without a handover', () => {
    expect(steps('ACTIVE', {}, [['2026-11-03', 'ACTIVE']])).toEqual(['2026-11-03 RECEIVED', '2026-11-03 IN_REVIEW']);
  });
});

describe('what the client has to do', () => {
  const documents = [doc('Bank statement', 'PENDING_COLLECTION'), doc('GST certificate', 'REJECTED'), doc('Rent agreement', 'RE_REQUESTED'), doc('Licence', 'EXPIRED'), doc('Photo', 'REQUESTED'), doc('PAN card', 'APPROVED'), doc('Udyam', 'MANAGER_APPROVED'), doc('Invoice', 'RECEIVED'), doc('Lease', 'UNDER_VERIFICATION'), doc('Passport', 'WAIVED'), doc('Visa', 'NOT_APPLICABLE')];

  it('counts the documents to send and names them, without saying why one is needed again', () => {
    const seen = file('ACTIVE', { documents });
    expect(seen.needed).toBe(5);
    expect(seen.documents).toEqual([
      { name: 'Bank statement', state: 'SEND' }, { name: 'GST certificate', state: 'SEND_AGAIN' }, { name: 'Rent agreement', state: 'SEND_AGAIN' }, { name: 'Licence', state: 'SEND_AGAIN' }, { name: 'Photo', state: 'SEND' },
      { name: 'PAN card', state: 'ACCEPTED' }, { name: 'Udyam', state: 'ACCEPTED' }, { name: 'Invoice', state: 'RECEIVED' }, { name: 'Lease', state: 'RECEIVED' },
    ]);
  });

  it('is nothing only when nothing at all is open', () => {
    expect(file('ACTIVE', { documents: [doc('PAN card', 'APPROVED')] }).needed).toBe(0);
    expect(file('ACTIVE', { documents: [doc('PAN card', 'APPROVED'), doc('Factory licence', 'REQUESTED', false)] }).needed).toBeNull();
    expect(file('ACTIVE', { documents: [doc('Factory licence', 'WAIVED', false)] }).needed).toBe(0);
  });

  it('never names a document the firm has not shown', () => {
    expect(JSON.stringify(file('ACTIVE', { documents: [doc('Internal credit note', 'REQUESTED', false), doc('PAN card', 'REQUESTED')] }))).not.toContain('Internal');
  });

  it('is unknown, not nothing, when the firm shows no documents but waits for one', () => {
    expect(file('ACTIVE', { documents }, undefined, { showDocuments: false })).toMatchObject({ needed: null, documents: null });
    expect(file('ACTIVE', { documents: [doc('PAN card', 'APPROVED')] }, undefined, { showDocuments: false })).toMatchObject({ needed: 0, documents: null });
  });

  it('includes a signed paper that the client was asked for by email', () => {
    const paper = (status: string) => file('ACTIVE', { mandateRequests: [{ mandateType: 'Loan mandate', status }] });
    expect(paper('PENDING_UPLOAD')).toMatchObject({ needed: 1, documents: [{ name: 'Loan mandate', state: 'SEND' }] });
    expect(paper('REJECTED')).toMatchObject({ needed: 1, documents: [{ name: 'Loan mandate', state: 'SEND_AGAIN' }] });
    expect(paper('UPLOADED')).toMatchObject({ needed: 0, documents: [{ name: 'Loan mandate', state: 'RECEIVED' }] });
    expect(paper('VERIFIED')).toMatchObject({ needed: 0, documents: [{ name: 'Loan mandate', state: 'ACCEPTED' }] });
    expect(paper('SUPERSEDED')).toMatchObject({ needed: 0, documents: [] });
  });

  it('is nothing on a finished file, whatever was left open in the CRM', () => {
    expect(file('COMPLETED', { documents: [doc('Bank statement', 'REQUESTED'), doc('PAN card', 'APPROVED'), doc('Hidden', 'REQUESTED', false)], mandateRequests: [{ mandateType: 'Loan mandate', status: 'PENDING_UPLOAD' }] }))
      .toMatchObject({ needed: 0, documents: [{ name: 'PAN card', state: 'ACCEPTED' }] });
  });
});

describe('the expected date', () => {
  it('is the file’s own, or else its timeline’s, as a day in India', () => {
    expect(file('ACTIVE').expected).toBe('2027-01-12');
    expect(file('ACTIVE', { dueDate: new Date('2027-01-11T20:30:00Z') }).expected).toBe('2027-01-12');
    expect(file('ACTIVE', { dueDate: null, timeline: { targetDate: new Date('2027-02-01T00:00:00Z') } }).expected).toBe('2027-02-01');
    expect(file('ACTIVE', { dueDate: null }).expected).toBeNull();
  });

  it('is late from the day after, never on the day itself', () => {
    expect(file('ACTIVE', { dueDate: at('2026-12-24') }).late).toBe(false);
    expect(file('ACTIVE', { dueDate: at('2026-12-23') }).late).toBe(true);
    expect(file('COMPLETED', { dueDate: at('2026-12-01') })).toMatchObject({ late: false });
  });

  it('stays inside the firm unless it chose to show it', () => {
    expect(file('ACTIVE', { dueDate: at('2026-12-01') }, undefined, { showExpected: false })).toMatchObject({ expected: null, late: false });
  });
});

describe('messages', () => {
  const caseNotes = [{ content: 'Filed today', createdAt: at('2026-12-20') }];
  it('are shown with their day, or left out altogether', () => {
    expect(file('ACTIVE', { caseNotes }).updates).toEqual([{ at: '2026-12-20T06:00:00.000Z', text: 'Filed today' }]);
    expect(file('ACTIVE', { caseNotes }, undefined, { showUpdates: false }).updates).toBeNull();
  });
});
