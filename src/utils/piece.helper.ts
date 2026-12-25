/**
 * Lists that grow with the firm are sent in pieces, newest first: `?limit=100`, then `?limit=100&after=<next of the last reply>`.
 * The mark is the last row's own date and id, so rows that come or go between two pieces neither repeat nor hide another,
 * and no row is looked up by an id that came from outside.
 */
import { ValidationError } from '../types/exceptions';
import { parseUuid } from '../domain/billing';

export interface Piece { limit: number; after?: { createdAt: Date; id: string } }

/** Undefined without `limit`: the whole list, as websites opened before the pieces existed ask for it. */
export function parsePiece({ limit, after }: { limit?: unknown; after?: unknown }): Piece | undefined {
  if (limit === undefined) return undefined;
  if (typeof limit !== 'string' || !/^([1-9]\d?|1\d\d|200)$/.test(limit)) throw new ValidationError('limit must be a whole number from 1 to 200.');
  if (after === undefined) return { limit: Number(limit) };
  const mark = typeof after === 'string' ? /^(\d{4}-\d\d-\d\dT[\d:.]+Z)_(.+)$/.exec(after) : null, createdAt = new Date(mark?.[1] ?? NaN);
  if (isNaN(createdAt.getTime())) throw new ValidationError('after must be the mark the last piece ended with.');
  return { limit: Number(limit), after: { createdAt, id: parseUuid(mark![2], 'after') } };
}

export const NEWEST_FIRST: Array<{ createdAt: 'desc' } | { id: 'desc' }> = [{ createdAt: 'desc' }, { id: 'desc' }];

/** For findMany: one row more than asked for, to know whether anything follows. Goes into `AND`, beside the caller's scope. */
export const pieceOf = ({ limit, after }: Piece) => ({
  take: limit + 1,
  where: after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {},
});

/** The reply: the rows asked for and the mark of the last one, null at the end of the list. */
export function cutPiece<T extends { createdAt: Date; id: string }, R>(rows: T[], { limit }: Piece, show: (row: T) => R): { data: R[]; next: string | null } {
  const last = rows[limit - 1];
  return { data: rows.slice(0, limit).map(show), next: rows.length > limit && last ? `${last.createdAt.toISOString()}_${last.id}` : null };
}
