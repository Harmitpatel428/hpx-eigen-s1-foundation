import { Worker } from 'worker_threads';
import { TemporaryServiceError } from '../../types/exceptions';
import { logger } from '../../utils/logger';

/**
 * Checking one password takes almost half a second of pure computing. Done on the server's own thread, a hundred
 * guesses at once made everybody else wait for eight seconds. Here they wait in a line of their own, and past
 * LONGEST_LINE a visitor is asked to try again at once instead of after eight seconds or more.
 * ponytail: one thread, two or three passwords a second; a few threads if real people ever have to wait for it.
 */
const LONGEST_LINE = 20;
const WORK = `
  const { parentPort, workerData } = require('worker_threads');
  const bcrypt = require(workerData);
  parentPort.on('message', ({ id, task, args }) => {
    try { parentPort.postMessage({ id, value: bcrypt[task](...args) }); } catch (err) { parentPort.postMessage({ id, error: String(err) }); }
  });`;

const line = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
let worker: Worker | null = null;
let last = 0;

function open(): Worker {
  const opened = new Worker(WORK, { eval: true, workerData: require.resolve('bcryptjs') });
  opened.on('message', ({ id, value, error }) => {
    const asked = line.get(id);
    line.delete(id);
    if (error) asked?.reject(new Error(error)); else asked?.resolve(value);
  });
  const lost = (err: unknown) => {
    if (worker !== opened) return;
    worker = null; // the next password opens a new one
    logger.error({ err }, 'The password thread stopped');
    for (const { reject } of line.values()) reject(new TemporaryServiceError());
    line.clear();
  };
  opened.on('error', lost).on('exit', lost);
  opened.unref(); // never the reason why the program cannot end
  return opened;
}

const ask = <T>(task: 'hashSync' | 'compareSync', ...args: [string, string | number]) => new Promise<T>((resolve, reject) => {
  if (line.size >= LONGEST_LINE) return reject(new TemporaryServiceError());
  worker ??= open();
  line.set(++last, { resolve, reject });
  worker.postMessage({ id: last, task, args });
});

export const hashPassword = (password: string) => ask<string>('hashSync', password, 12);
export const isPassword = (password: string, hash: string) => ask<boolean>('compareSync', password, hash);
