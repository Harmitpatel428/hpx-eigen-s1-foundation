/**
 * What a client reads about their file. Pure: rows in, words for the page out.
 *
 * Every date is one the CRM recorded. Names of staff, reasons and internal notes never enter here.
 */
import { BUSINESS_TZ } from '../utils/follow-up.helper';
import { toClientDocStatus } from './portal';

export interface Shows { showExpected: boolean; showDocuments: boolean; showUpdates: boolean }

export interface FileRow {
  caseNumber: string | null;
  dueDate: Date | null;
  timeline: { targetDate: Date | null } | null;
  documents: { name: string; status: string; clientVisible: boolean }[];
  /** Only the ones the firm shows. */
  caseNotes: { content: string; createdAt: Date }[];
  mandateRequests: { mandateType: string; status: string }[];
}

type State = 'ARRIVED' | 'IN_REVIEW' | 'VERIFIED' | 'PROCESSING' | 'BACK' | 'COMPLETED';
type Step = Exclude<State, 'ARRIVED'> | 'RECEIVED';
type DocState = 'SEND' | 'SEND_AGAIN' | 'RECEIVED' | 'ACCEPTED';

/** [what the client reads, finished stages of 5]. Handed to Process but not accepted: nobody works on it yet. */
const STANDS: Record<string, [State, number]> = {
  INCOMING: ['ARRIVED', 1], ACTIVE: ['IN_REVIEW', 1], DOCUMENTATION_READY: ['VERIFIED', 3], PENDING_PROCESS_REVIEW: ['VERIFIED', 3],
  TRANSFERRED_TO_PROCESS: ['PROCESSING', 3], RETURNED_TO_DOCUMENTATION: ['BACK', 1], RETURNED: ['BACK', 1], COMPLETED: ['COMPLETED', 5],
};

/** A handover to Process says "the documents are verified", which some files have no other record of. */
const STEPS: Record<string, Step> = {
  INCOMING: 'RECEIVED', ACTIVE: 'IN_REVIEW', RETURNED: 'BACK', DOCUMENTATION_READY: 'VERIFIED', PENDING_PROCESS_REVIEW: 'VERIFIED',
  TRANSFERRED_TO_PROCESS: 'PROCESSING', RETURNED_TO_DOCUMENTATION: 'BACK', COMPLETED: 'COMPLETED',
};

const SENT_BEFORE = new Set(['REJECTED', 'RE_REQUESTED', 'EXPIRED']);
const documentState = (status: string): DocState | null => {
  const known = toClientDocStatus(status);
  return known === 'ACTION_REQUIRED' ? (SENT_BEFORE.has(status) ? 'SEND_AGAIN' : 'SEND') : known === 'AWAITING_REVIEW' ? 'RECEIVED' : known && 'ACCEPTED';
};
/** A paper to sign, asked for by email. */
const PAPER: Record<string, DocState | undefined> = { PENDING_UPLOAD: 'SEND', EXPIRED: 'SEND', REJECTED: 'SEND_AGAIN', UPLOADED: 'RECEIVED', VERIFIED: 'ACCEPTED' };

const dayInIndia = (date: Date) => date.toLocaleDateString('en-CA', { timeZone: BUSINESS_TZ });

function historyOf(moves: { at: Date; to: string }[]) {
  const history: { at: string; step: Step }[] = [];
  const add = (at: Date, step: Step) => history.push({ at: at.toISOString(), step });
  for (const { at, to } of moves) {
    const step = STEPS[to];
    if (!step || step === history.at(-1)?.step) continue;
    if (!history.length && step !== 'RECEIVED') add(at, 'RECEIVED');
    if (step !== 'RECEIVED' || !history.length) add(at, step); // back in the queue is not a second arrival
  }
  return history;
}

/** `stands`: where the case is now. `moves`: how it got there, oldest first (caseMoves in client-journeys.service). */
export function clientFile(c: FileRow, stands: string, moves: { at: Date; to: string }[], shows: Shows, now: Date) {
  const [state, done] = STANDS[stands] ?? STANDS.INCOMING;
  const finished = state === 'COMPLETED';
  const all = [
    ...c.mandateRequests.flatMap(({ mandateType, status }) => (PAPER[status] ? [{ name: mandateType, state: PAPER[status], shown: true }] : [])),
    ...c.documents.flatMap(({ name, status, clientVisible }) => { const is = documentState(status); return is ? [{ name, state: is, shown: clientVisible }] : []; }),
  ].filter((doc) => !finished || !doc.state.startsWith('SEND')); // nothing is asked for a finished file any more
  const open = all.filter((doc) => doc.state.startsWith('SEND'));
  const asked = shows.showDocuments ? open.filter((doc) => doc.shown).length : 0;
  const due = shows.showExpected ? c.dueDate ?? c.timeline?.targetDate : null;
  const expected = due ? dayInIndia(due) : null;
  return {
    caseNumber: c.caseNumber ?? '', state, done,
    /** null: something is open that the firm has not shown. "Nothing is needed from you" would be a lie. */
    needed: asked || (open.length ? null : 0),
    late: !finished && expected !== null && expected < dayInIndia(now),
    expected,
    history: historyOf(moves),
    documents: shows.showDocuments ? all.filter((doc) => doc.shown).map(({ name, state: is }) => ({ name, state: is })) : null,
    updates: shows.showUpdates ? c.caseNotes.map(({ content, createdAt }) => ({ at: createdAt.toISOString(), text: content })) : null,
  };
}
export type ClientFile = ReturnType<typeof clientFile>;
