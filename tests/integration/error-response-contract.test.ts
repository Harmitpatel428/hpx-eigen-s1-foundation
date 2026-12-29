/**
 * The global error handler's response body is a client contract. AppException gained an optional
 * `details`; every exception that does not set it must serialize exactly as it did before.
 */
import 'dotenv/config';
import { describe, it, expect } from '@jest/globals';
import app from '../../src/app';
import * as exceptions from '../../src/types/exceptions';

const { AppException, BulkAssignRejectedError } = exceptions;

const stack = ((app as any)._router ?? (app as any).router).stack as { handle: (...a: any[]) => unknown }[];
const handler = stack[stack.length - 1].handle;

function send(err: unknown): { status: number; raw: string } {
  const out = { status: 0, raw: '' };
  const res = { status(s: number) { out.status = s; return this; }, json(b: unknown) { out.raw = JSON.stringify(b); return this; } };
  handler(err, { path: '/x' }, res, () => undefined);
  return out;
}

const existing = Object.entries(exceptions).filter(([name, C]) =>
  typeof C === 'function' && C.prototype instanceof AppException && !['BulkAssignRejectedError', 'OpenComponentsError', 'TooManyTriesError'].includes(name)) as [string, new (...a: any[]) => InstanceType<typeof AppException>][];

describe('error response contract', () => {
  it('covers the existing exception classes', () => expect(existing.length).toBeGreaterThan(10));

  it.each(existing)('%s serializes byte-identically to the pre-details body', (_name, C) => {
    const err = new C('msg');
    const { status, raw } = send(err);
    expect(status).toBe(err.httpStatus);
    expect(raw).toBe(JSON.stringify({ code: err.code, message: err.message, retryTag: err.retryTag, correlationId: 'unknown' }));
  });

  it('too many tries says until when, so the page can show it in the visitor\'s own time', () => {
    const until = new Date(Date.now() + 5 * 60_000);
    const res: any = { headers: {}, setHeader(k: string, v: number) { this.headers[k] = v; }, status(s: number) { this.code = s; return this; }, json(b: unknown) { this.body = b; } };
    handler(new exceptions.TooManyTriesError(until), { path: '/x' }, res, () => undefined);
    expect([res.code, res.headers['Retry-After'], res.body.details]).toEqual([429, 300, { until: until.toISOString() }]);
  });

  it('an unexpected error is unchanged', () => {
    expect(send(new Error('boom'))).toEqual({
      status: 500, raw: JSON.stringify({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', correlationId: 'unknown' }),
    });
  });

  it('open components are named in the sentence and in details', () => {
    const open = [{ selectionId: 's1', componentName: 'Interest', clientName: 'Indus', state: 'DUE_SOON', holderName: 'Meera' }] as ConstructorParameters<typeof exceptions.OpenComponentsError>[0];
    const { status, raw } = send(new exceptions.OpenComponentsError(open));
    expect(status).toBe(422);
    expect(JSON.parse(raw)).toMatchObject({ code: 'COMPONENTS_OPEN', message: 'Indus still has 1 open component: Interest (held by Meera). File each one and have it checked, or stop it with a reason.', details: { open } });
  });

  it('a bulk rejection adds details', () => {
    const items = [{ selectionId: 's1', reason: 'NOT_ON_CASE' as const }];
    const { status, raw } = send(new BulkAssignRejectedError(items));
    expect(status).toBe(422);
    expect(JSON.parse(raw)).toMatchObject({ code: 'BULK_ASSIGN_REJECTED', details: { items } });
  });
});
