// Mutual exclusion for one state directory: an in-process queue, so callers in this process wait
// without polling, and an advisory lock file, so other processes wait too.

import { open, stat, unlink } from "node:fs/promises";

export interface LockOptions {
  /** Longest wait for the lock before giving up. */
  timeoutMs: number;
  /** A lock file older than this is taken to be left by a crashed process and removed. */
  staleMs: number;
}

/** The lock could not be taken in time. */
export class StateLockError extends Error {
  constructor(path: string, ms: number) {
    super(`The state lock ${path} could not be taken within ${ms} ms.`);
    this.name = "StateLockError";
  }
}

/** Per lock file path: the tail of this process's queue. */
const queues = new Map<string, Promise<void>>();

/** Runs `work` while holding the lock at `path`. */
export async function withLock<T>(
  path: string,
  options: LockOptions,
  work: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve();
  let release = () => {};
  const mine = new Promise<void>((done) => {
    release = done;
  });
  const tail = previous.then(() => mine);
  queues.set(path, tail);
  try {
    await previous;
    await acquire(path, options);
    try {
      return await work();
    } finally {
      await unlink(path).catch(() => undefined);
    }
  } finally {
    release();
    if (queues.get(path) === tail) queues.delete(path);
  }
}

async function acquire(path: string, options: LockOptions): Promise<void> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      const age = Date.now() - (await stat(path)).mtimeMs;
      if (age > options.staleMs) {
        await unlink(path).catch(() => undefined);
        continue;
      }
    } catch {
      continue; // removed in the meantime
    }
    if (Date.now() - started > options.timeoutMs) throw new StateLockError(path, options.timeoutMs);
    await new Promise((done) => setTimeout(done, Math.min(50, 2 + attempt * 2)));
  }
}
