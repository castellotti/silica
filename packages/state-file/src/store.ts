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
  type UpstreamRecord,
} from "@castellotti/core";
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
  upstream: "upstream.json",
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
type UpstreamFile = { [store: string]: { [key: string]: UpstreamRecord } };

const GAP_STATUSES: readonly GapStatus[] = [
  "open",
  "in-progress",
  "resolved",
  "abandoned",
  "needs-allowlist",
];

/** A gap asked about again: the count goes up, and one that was closed is open again. */
function reopened(
  known: GapRecord,
  gap: { concept?: string; key?: string },
  day: string,
): GapRecord {
  const closed = known.status === "resolved" || known.status === "abandoned";
  const { attempts: _attempts, ...rest } = known;
  return {
    ...(closed ? rest : known),
    count: known.count + 1,
    lastSeen: day > known.lastSeen ? day : known.lastSeen,
    status: closed ? "open" : known.status,
    ...(known.concept === undefined && gap.concept !== undefined ? { concept: gap.concept } : {}),
    ...(known.key === undefined && gap.key !== undefined ? { key: gap.key } : {}),
  };
}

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
      for (const fact of delta.facts ?? []) {
        const facts = slot(file.facts, fact.store);
        const f = own(facts, fact.key) ?? { lookups: 0, verified: 0, failed: 0 };
        f.lookups += fact.lookups ?? 0;
        f.verified += fact.verified ?? 0;
        f.failed += fact.failed ?? 0;
        facts[fact.key] = f;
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
    gap: { store: string; terms: string[]; concept?: string; key?: string },
    day: string,
  ): Promise<GapRecord> {
    const id = gapId(gap.store, gap.terms);
    return this.#update<GapFile, GapRecord>("gaps", (file) => {
      const known = own(file, id);
      const next: GapRecord = known
        ? reopened(known, gap, day)
        : {
            id,
            store: gap.store,
            terms: [...gap.terms],
            ...(gap.concept !== undefined ? { concept: gap.concept } : {}),
            ...(gap.key !== undefined ? { key: gap.key } : {}),
            firstSeen: day,
            lastSeen: day,
            count: 1,
            status: "open",
          };
      check(next, "gap");
      file[id] = next;
      return next;
    });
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

  async setGapStatus(
    id: string,
    status: GapStatus,
    extra?: { attempts?: number; host?: string },
  ): Promise<void> {
    if (!GAP_STATUSES.includes(status)) throw new Error(`Unknown gap status: ${status}`);
    await this.#update<GapFile>("gaps", (file) => {
      const known = own(file, id);
      if (!known) throw new Error(`Unknown gap: ${id}`);
      const { host: oldHost, attempts: oldAttempts, ...rest } = known;
      const attempts = extra?.attempts ?? oldAttempts;
      const host = extra ? extra.host : status === "needs-allowlist" ? oldHost : undefined;
      const next: GapRecord = {
        ...rest,
        status,
        ...(attempts !== undefined ? { attempts } : {}),
        ...(host !== undefined ? { host } : {}),
      };
      check(next, "gap");
      file[id] = next;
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

  // --- upstream proposals ------------------------------------------------------------------

  /** Where a fact was last proposed upstream, if it was. */
  async getUpstream(store: string, key: FactKey): Promise<UpstreamRecord | undefined> {
    return own(own(await this.#read<UpstreamFile>("upstream"), store), key);
  }

  /** Records an upstream proposal; a later one for the same fact replaces it. */
  async putUpstream(record: UpstreamRecord): Promise<void> {
    check(record, "upstream");
    await this.#update<UpstreamFile>("upstream", (file) => {
      slot(file, record.store)[record.key] = record;
    });
  }

  // --- files --------------------------------------------------------------------------------

  /** Reads a section; a missing file is empty, an unreadable one is empty and reported. */
  async #read<T extends object>(section: Section): Promise<T> {
    return (await this.#readFile<T>(section)).data;
  }

  /**
   * Reads a section and says what was wrong with it, if anything: `unparseable` (not JSON, or an
   * unknown format) or `io` (the file could not be read at all).
   */
  async #readFile<T extends object>(
    section: Section,
  ): Promise<{ data: T; problem?: "unparseable" | "io" }> {
    const name = FILES[section];
    let text: string;
    try {
      text = await readFile(join(this.#dir, name), "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { data: {} as T };
      this.#report(name, `could not be read (${code ?? "error"})`);
      return { data: {} as T, problem: "io" };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isPlainObject(parsed) && parsed.format === FORMAT && isPlainObject(parsed.data)) {
        return { data: parsed.data as T };
      }
      this.#report(name, "has an unknown format");
    } catch {
      this.#report(name, "is not valid JSON");
    }
    return { data: {} as T, problem: "unparseable" };
  }

  /**
   * Read-modify-write of one section under the directory lock. A file that cannot be parsed is
   * moved aside first (kept for inspection) and the section starts empty; a file that cannot be
   * read at all aborts the write, so a passing I/O error never discards state.
   */
  async #update<T extends object, R = void>(section: Section, change: (data: T) => R): Promise<R> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    return withLock(join(this.#dir, "state.lock"), this.#lock, async () => {
      const { data, problem } = await this.#readFile<T>(section);
      const path = join(this.#dir, FILES[section]);
      if (problem === "io") throw new Error(`The state file ${FILES[section]} could not be read.`);
      if (problem === "unparseable") {
        const aside = `${path}.unreadable-${Date.now()}`;
        await rename(path, aside);
        this.#report(FILES[section], "was moved aside", aside);
      }
      const result = change(data);
      const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(temp, `${JSON.stringify({ format: FORMAT, data })}\n`, { mode: 0o600 });
      await rename(temp, path);
      return result;
    });
  }

  /** Records a problem once per file and message; the latest occurrence wins. */
  #report(file: string, message: string, movedTo?: string): void {
    const known = this.#problems.findIndex((p) => p.file === file && p.message === message);
    if (known !== -1) this.#problems.splice(known, 1);
    this.#problems.push({ file, message, ...(movedTo !== undefined ? { movedTo } : {}) });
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
