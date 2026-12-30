/**
 * What a firm may set up, and where choosing a status leads. Pure rules, no database.
 * The website asks the server; the database keeps the rules that need only one row a second time.
 */
export type Stage = 'APPLICATION' | 'CLAIM';
export const STAGES: readonly Stage[] = ['APPLICATION', 'CLAIM'];
export const STAGE_WORD: Record<Stage, string> = { APPLICATION: 'Application', CLAIM: 'Claim' };
export const MAX_NAME = 80;

export type StatusRule = {
  id: string; stage: Stage; name: string; displayOrder: number;
  autoNextId: string | null; startsNextCycle: boolean; finishes: boolean; archived: boolean;
};

export const cleanName = (v: string) => v.trim().replace(/\s+/g, ' ');
const same = (a: string, b: string) => cleanName(a).toLowerCase() === cleanName(b).toLowerCase();

/** Application first, then Claim, each in the firm's order. */
export const inOrder = <S extends StatusRule>(list: S[]): S[] =>
  [...list].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || a.displayOrder - b.displayOrder || a.id.localeCompare(b.id));

/** The chosen status and every automatic move after it. A loop stops at the first repeat. */
export function pathFrom<S extends StatusRule>(list: S[], chosen: S): { path: S[]; loop: S | null } {
  const byId = new Map(list.map(s => [s.id, s])), path = [chosen];
  for (let at = chosen; at.autoNextId;) {
    const next = byId.get(at.autoNextId);
    if (!next) break;
    if (path.includes(next)) return { path, loop: next };
    path.push(at = next);
  }
  return { path, loop: null };
}

/** The next active status in order, across the stages. From "Not set" or another list: the first one. */
export function usualNext<S extends StatusRule>(list: S[], currentId: string | null): S | null {
  const all = inOrder(list), at = all.findIndex(s => s.id === currentId);
  return all.slice(at + 1).find(s => !s.archived) ?? null;
}

/** Why this list cannot be saved like this, in words; null when it can. `changed` is the status just edited or added. */
export function listError(list: StatusRule[], changed: StatusRule): string | null {
  const name = cleanName(changed.name);
  if (!name) return 'Enter a name.';
  if (name.length > MAX_NAME) return `At most ${MAX_NAME} characters.`;
  if (!STAGES.includes(changed.stage)) return 'Choose Application or Claim.';
  if (!changed.archived) {
    const twin = list.find(s => s.id !== changed.id && !s.archived && s.stage === changed.stage && same(s.name, name));
    if (twin) return `${STAGE_WORD[changed.stage]} already has a status called “${twin.name}”.`;
  }
  if (changed.finishes && changed.startsNextCycle) return 'A status can complete the component or start the next claim cycle, not both.';
  if (changed.finishes && changed.autoNextId) return 'A status that completes the component cannot move on to another one.';
  if (changed.startsNextCycle && !changed.autoNextId) return 'Choose which status the next claim cycle begins with.';
  if (changed.autoNextId) {
    const to = list.find(s => s.id === changed.autoNextId);
    if (!to) return 'Choose a status of this list.';
    if (to.archived) return `“${to.name}” is archived. Choose an active status.`;
  }
  // The change can close a circle, or spoil a cycle start, that begins at another status.
  for (const s of list) {
    if (s.archived && s.id !== changed.id) continue; // nobody can choose it, and bringing it back checks it again
    const { path, loop } = pathFrom(list, s);
    if (loop) return `This would go round for ever: ${[...path.slice(path.indexOf(loop)), loop].map(p => p.name).join(' → ')}.`;
    if (s.startsNextCycle && path.slice(1).some(p => p.finishes || p.startsNextCycle)) return 'The next claim cycle cannot begin with a status that completes the component or starts another cycle.';
  }
  return null;
}

/** Why it cannot be archived; null when it can. */
export function archiveError(list: StatusRule[], id: string): string | null {
  const from = list.filter(s => !s.archived && s.id !== id && s.autoNextId === id);
  if (from.length) return `“${from.map(s => s.name).join('”, “')}” moves on to it. Change that first.`;
  if (!list.some(s => !s.archived && s.id !== id)) return 'It is the last one of the list. Add another first.';
  return null;
}

/** Calendar days after the Proposed Date, or after the Actual Date where there is no other. Null without dates. */
export function daysLate(day: Date, dates: { proposedDate: Date | null; actualDate: Date } | null): number | null {
  const by = dates && (dates.proposedDate ?? dates.actualDate);
  return by ? Math.max(0, Math.round((day.getTime() - by.getTime()) / 86_400_000)) : null;
}

export type Urgency = 'OVERDUE' | 'WEEK' | 'NO_DATES' | 'ON_TRACK';
export const URGENCY_ORDER: readonly Urgency[] = ['OVERDUE', 'WEEK', 'NO_DATES', 'ON_TRACK'];
/** How an open component sorts. The website words it (src/domain/due.ts there). Nobody's component without dates waits for a person first. */
export function urgencyOf(c: { proposedDate: Date | null; actualDate: Date | null; assigned: boolean }, today: Date): Urgency {
  const by = c.proposedDate ?? c.actualDate;
  if (!by) return c.assigned ? 'NO_DATES' : 'ON_TRACK';
  const left = Math.round((by.getTime() - today.getTime()) / 86_400_000);
  return left < 0 ? 'OVERDUE' : left <= 7 ? 'WEEK' : 'ON_TRACK';
}
