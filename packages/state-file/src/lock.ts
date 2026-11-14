// Mutual exclusion for one state directory: an in-process queue, so callers in this process wait
// without polling, and an advisory lock file, so other processes wait too. The lock file holds a
// unique token; a process removes the lock only while it still holds its own token.

import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, stat, unlink } from "node:fs/promises";

export interface LockOptions {
  /** Longest wait for the lock file, once it is this caller's turn in its process. */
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
    const token = await acquire(path, options);
    try {
      return await work();
    } finally {
      await releaseLock(path, token);
    }
  } finally {
    release();
    if (queues.get(path) === tail) queues.delete(path);
  }
}

/** Takes the lock file and returns the token written into it. */
async function acquire(path: string, options: LockOptions): Promise<string> {
  const token = `${process.pid} ${randomBytes(12).toString("hex")}`;
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(token);
      } finally {
        await handle.close();
      }
      return token;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    await breakIfStale(path, options.staleMs);
    // Every pass waits and checks the time limit, whatever happened above.
    if (Date.now() - started > options.timeoutMs) throw new StateLockError(path, options.timeoutMs);
    await new Promise((done) => setTimeout(done, Math.min(50, 2 + attempt * 2)));
  }
}

/**
 * Removes a stale lock so that only one waiter can do it: the lock is renamed to a name of this
 * waiter's own, and removed only if it is still the stale lock that was examined. If a fresh lock
 * was taken in between, it is put back.
 */
async function breakIfStale(path: string, staleMs: number): Promise<void> {
  let seen: string;
  try {
    if (Date.now() - (await stat(path)).mtimeMs <= staleMs) return;
    seen = await readFile(path, "utf8");
  } catch {
    return; // gone, or not readable: wait and try again
  }
  const aside = `${path}.stale-${randomBytes(6).toString("hex")}`;
  try {
    await rename(path, aside);
  } catch {
    return; // another waiter moved it first
  }
  try {
    const moved = await readFile(aside, "utf8");
    // Not the lock examined: a fresh lock. Put it back unless another lock exists by now.
    if (moved !== seen) await link(aside, path).catch(() => undefined);
  } finally {
    await unlink(aside).catch(() => undefined);
  }
}

/** Removes the lock file if it still holds this caller's token. */
async function releaseLock(path: string, token: string): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) === token) await unlink(path);
  } catch {
    // already gone
  }
}
