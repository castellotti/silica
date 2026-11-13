// The JSON-file StateStore: one directory, one file per section, each write a read-modify-write
// under the directory lock, written to a temporary file and renamed into place. Every record is
// checked by the privacy validator before it is written; a violation aborts the write.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertRecordPrivate,
  type CachedVerdict,
  type CounterDelta,
  type FactKey,
  type GapRecord,
  type GapStatus,
  gapId,
  isPlainObject,
  type LedgerEntry,
  type RecordKind,
  type StateStore,
} from "@silica/core";
import { type LockOptions, withLock } from "./lock.ts";

export interface FileStateOptions {
  /** The state directory; created if missing. */
  dir: string;
  /** Longest wait for the directory lock. Default 5 s. */
  lockTimeoutMs?: number;
  /** Age after which a lock file is taken to be stale. Default 30 s. */
  staleLockMs?: number;
}

/** A state file that could not be read and was treated as empty. */
export interface StateProblem {
  file: string;
  message: string;
  /** Where the unreadable file was moved, if it was. */
  movedTo?: string;
}

const FORMAT = 1;
const FILES = {
  verdicts: "verdicts.json",
  counters: "counters.json",
  gaps: "gaps.json",
  ledger: "ledger.json",
} as const;
type Section = keyof typeof FILES;

const PRIVACY = { attribution: "none" } as const;

interface VerdictFile {
  [store: string]: { [key: string]: { rev: string; entry: CachedVerdict } };
}
type DeploymentCounts = {
  lookups: number;
  notCovered: number;
  researchNeeded: number;
  submits: number;
};
type FactCounts = { lookups: number; verified: number; failed: number };
interface CounterFile {
  days: { [day: string]: DeploymentCounts };
  facts: { [store: string]: { [key: string]: FactCounts } };
}
type GapFile = { [id: string]: GapRecord };
type LedgerFile = { [id: string]: LedgerEntry };

const GAP_STATUSES: readonly GapStatus[] = ["open", "in-progress", "resolved", "abandoned"];

export class FileStateStore implements StateStore {
  readonly #dir: string;
  readonly #lock: LockOptions;
  readonly #problems: StateProblem[] = [];

  constructor(options: FileStateOptions) {
    this.#dir = options.dir;
    this.#lock = {
      timeoutMs: options.lockTimeoutMs ?? 5000,
      staleMs: options.staleLockMs ?? 30_000,
    };
  }

  /** State files that could not be read since this instance was created (for `silica status`). */
  problems(): readonly StateProblem[] {
    return this.#problems;
  }

  // --- verification cache -------------------------------------------------------------------

  async getVerdict(
    store: string,
    key: FactKey,
    storeRevision: string,
  ): Promise<CachedVerdict | undefined> {
    const file = await this.#read<VerdictFile>("verdicts");
    const slot = own(own(file, store), key);
    return slot !== undefined && slot.rev === storeRevision ? slot.entry : undefined;
  }

  /** Keeps one verdict per fact: the one for the latest revision written. */
  async putVerdict(
    store: string,
    key: FactKey,
    storeRevision: string,
    entry: CachedVerdict,
  ): Promise<void> {
    check({ store, key, storeRevision, entry }, "cache");
    await this.#update<VerdictFile>("verdicts", (file) => {
      slot(file, store)[key] = { rev: storeRevision, entry };
    });
  }

  // --- counters -----------------------------------------------------------------------------

  async count(delta: CounterDelta, day: string): Promise<void> {
    check({ ...delta, day }, "counter");
    await this.#update<CounterFile>("counters", (file) => {
      file.days = isPlainObject(file.days) ? file.days : {};
      file.facts = isPlainObject(file.facts) ? file.facts : {};
      if (delta.deployment) {
        const d = own(file.days, day) ?? {
          lookups: 0,
          notCovered: 0,
          researchNeeded: 0,
          submits: 0,
        };
        d.lookups += delta.deployment.lookups ?? 0;
        d.notCovered += delta.deployment.notCovered ?? 0;
        d.researchNeeded += delta.deployment.researchNeeded ?? 0;
        d.submits += delta.deployment.submits ?? 0;
        file.days[day] = d;
      }
      if (delta.fact) {
        const facts = slot(file.facts, delta.fact.store);
        const f = own(facts, delta.fact.key) ?? { lookups: 0, verified: 0, failed: 0 };
        f.lookups += delta.fact.lookups ?? 0;
        f.verified += delta.fact.verified ?? 0;
        f.failed += delta.fact.failed ?? 0;
        facts[delta.fact.key] = f;
      }
    });
  }

  /** The counters as stored: per day for the deployment, totals per fact. */
  async counters(): Promise<CounterFile> {
    const file = await this.#read<CounterFile>("counters");
    return {
      days: isPlainObject(file.days) ? file.days : {},
      facts: isPlainObject(file.facts) ? file.facts : {},
    };
  }

  // --- gaps ---------------------------------------------------------------------------------

  async recordGap(
    gap: { store: string; terms: string[]; concept?: string },
    day: string,
  ): Promise<GapRecord> {
    const id = gapId(gap.store, gap.terms);
    let record: GapRecord | undefined;
    await this.#update<GapFile>("gaps", (file) => {
      const known = own(file, id);
      const next: GapRecord = known
        ? {
            ...known,
            count: known.count + 1,
            lastSeen: day > known.lastSeen ? day : known.lastSeen,
            // Asked again: a closed gap is open again.
            status:
              known.status === "resolved" || known.status === "abandoned" ? "open" : known.status,
            ...(known.concept === undefined && gap.concept !== undefined
              ? { concept: gap.concept }
              : {}),
          }
        : {
            id,
            store: gap.store,
            terms: [...gap.terms],
            ...(gap.concept !== undefined ? { concept: gap.concept } : {}),
            firstSeen: day,
            lastSeen: day,
            count: 1,
            status: "open",
          };
      check(next, "gap");
      file[id] = next;
      record = next;
    });
    if (!record) throw new Error("The gap was not recorded.");
    return record;
  }

  async listGaps(filter?: { store?: string; status?: GapStatus }): Promise<GapRecord[]> {
    const file = await this.#read<GapFile>("gaps");
    return Object.values(file)
      .filter(
        (g) =>
          (filter?.store === undefined || g.store === filter.store) &&
          (filter?.status === undefined || g.status === filter.status),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async setGapStatus(id: string, status: GapStatus): Promise<void> {
    if (!GAP_STATUSES.includes(status)) throw new Error(`Unknown gap status: ${status}`);
    await this.#update<GapFile>("gaps", (file) => {
      const known = own(file, id);
      if (!known) throw new Error(`Unknown gap: ${id}`);
      file[id] = { ...known, status };
    });
  }

  // --- write ledger -------------------------------------------------------------------------

  async getLedger(
    store: string,
    key: FactKey,
    valueHash: string,
  ): Promise<LedgerEntry | undefined> {
    return own(await this.#read<LedgerFile>("ledger"), ledgerId(store, key, valueHash));
  }

  async putLedger(entry: LedgerEntry): Promise<void> {
    check(entry, "ledger");
    await this.#update<LedgerFile>("ledger", (file) => {
      file[ledgerId(entry.store, entry.key, entry.valueHash)] = entry;
    });
  }

  // --- files --------------------------------------------------------------------------------

  /** Reads a section; a missing file is empty, an unreadable one is empty and reported. */
  async #read<T extends object>(section: Section): Promise<T> {
    const path = join(this.#dir, FILES[section]);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {} as T;
      this.#report(FILES[section], `could not be read (${(e as NodeJS.ErrnoException).code})`);
      return {} as T;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isPlainObject(parsed) && parsed.format === FORMAT && isPlainObject(parsed.data)) {
        return parsed.data as T;
      }
      this.#report(FILES[section], "has an unknown format");
    } catch {
      this.#report(FILES[section], "is not valid JSON");
    }
    return {} as T;
  }

  /**
   * Read-modify-write of one section under the directory lock. A file that cannot be parsed is
   * moved aside first (kept for inspection) rather than overwritten.
   */
  async #update<T extends object>(section: Section, change: (data: T) => void): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await withLock(join(this.#dir, "state.lock"), this.#lock, async () => {
      const before = this.#problems.length;
      const data = await this.#read<T>(section);
      const path = join(this.#dir, FILES[section]);
      if (this.#problems.length > before) {
        const aside = `${path}.unreadable-${Date.now()}`;
        await rename(path, aside).catch(() => undefined);
        const last = this.#problems.at(-1);
        if (last) last.movedTo = aside;
      }
      change(data);
      const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(temp, `${JSON.stringify({ format: FORMAT, data })}\n`, { mode: 0o600 });
      await rename(temp, path);
    });
  }

  #report(file: string, message: string): void {
    this.#problems.push({ file, message });
  }
}

/** Throws if a record would break the privacy rules; nothing is written then. */
function check(record: unknown, kind: RecordKind): void {
  assertRecordPrivate(record, kind, PRIVACY);
}

/** `obj[key]` only if it is the object's own property (no prototype keys such as `__proto__`). */
function own<V>(obj: { [key: string]: V } | undefined, key: string): V | undefined {
  return obj !== undefined && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** The nested object at `obj[key]`, created (as an own, prototype-free property) if missing. */
function slot<V>(obj: { [key: string]: { [k: string]: V } }, key: string): { [k: string]: V } {
  const known = own(obj, key);
  if (known !== undefined && isPlainObject(known)) return known;
  const created: { [k: string]: V } = Object.create(null);
  Object.defineProperty(obj, key, {
    value: created,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return created;
}

function ledgerId(store: string, key: FactKey, valueHash: string): string {
  return `${store} ${key} ${valueHash}`;
}
