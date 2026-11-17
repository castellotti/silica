import {
  type CachedVerdict,
  type CounterDelta,
  type FactKey,
  type Fetched,
  type Fetcher,
  type FetchFailure,
  type GapRecord,
  gapId,
  type LedgerEntry,
  type Probed,
  type StateStore,
  type Validation,
} from "@castellotti/core";
import { expect } from "vitest";

/** An invalid value must fail with an error at exactly `path` whose message contains `text`. */
export function expectError(result: Validation<unknown>, path: string, text: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toContainEqual({ path, message: expect.stringContaining(text) });
}

/** Joins lines into a markdown document. */
export const md = (...lines: string[]): string => lines.join("\n");

/** Fixed time for tests; move it by setting `ms`. */
export class TestClock {
  ms = Date.parse("2026-11-12T12:00:00Z");
  now(): Date {
    return new Date(this.ms);
  }
}

/** In-memory verdict cache: the part of the StateStore port the verifier uses. */
export class MemoryVerdicts implements Pick<StateStore, "getVerdict" | "putVerdict"> {
  readonly entries = new Map<string, CachedVerdict>();
  async getVerdict(store: string, key: FactKey, rev: string): Promise<CachedVerdict | undefined> {
    return this.entries.get(`${store} ${key} ${rev}`);
  }
  async putVerdict(store: string, key: FactKey, rev: string, entry: CachedVerdict): Promise<void> {
    this.entries.set(`${store} ${key} ${rev}`, entry);
  }
}

/** A fetcher serving fixed text at a fixed revision; replace `onProbe` / `onFetch` per test. */
export class FakeFetcher implements Fetcher {
  probes = 0;
  fetches = 0;
  rev = "rev-2";
  onProbe: (() => Promise<Probed | FetchFailure>) | undefined;
  onFetch: (() => Promise<Fetched | FetchFailure>) | undefined;
  readonly kind: Fetcher["kind"];
  text: string;
  constructor(kind: Fetcher["kind"], text: string) {
    this.kind = kind;
    this.text = text;
  }
  async probe(): Promise<Probed | FetchFailure> {
    this.probes++;
    return this.onProbe ? this.onProbe() : { ok: true, rev: this.rev };
  }
  async fetch(): Promise<Fetched | FetchFailure> {
    this.fetches++;
    return this.onFetch
      ? this.onFetch()
      : { ok: true, rev: this.rev, text: this.text, mediaType: "text/markdown" };
  }
}

/** In-memory StateStore that records every call; set `fail` to make each call throw. */
export class MemoryState extends MemoryVerdicts implements StateStore {
  fail = false;
  readonly counts: Array<{ delta: CounterDelta; day: string }> = [];
  readonly gaps = new Map<string, GapRecord>();
  override async getVerdict(store: string, key: FactKey, rev: string) {
    if (this.fail) throw new Error("state down");
    return super.getVerdict(store, key, rev);
  }
  async count(delta: CounterDelta, day: string): Promise<void> {
    if (this.fail) throw new Error("state down");
    this.counts.push({ delta, day });
  }
  async recordGap(
    gap: { store: string; terms: string[]; concept?: string },
    day: string,
  ): Promise<GapRecord> {
    if (this.fail) throw new Error("state down");
    const id = gapId(gap.store, gap.terms);
    const known = this.gaps.get(id);
    const record: GapRecord = known
      ? { ...known, count: known.count + 1, lastSeen: day }
      : { id, ...gap, firstSeen: day, lastSeen: day, count: 1, status: "open" };
    this.gaps.set(id, record);
    return record;
  }
  async listGaps(): Promise<GapRecord[]> {
    return [...this.gaps.values()];
  }
  async setGapStatus(): Promise<void> {}
  readonly ledger = new Map<string, LedgerEntry>();
  async getLedger(
    store: string,
    key: FactKey,
    valueHash: string,
  ): Promise<LedgerEntry | undefined> {
    return this.ledger.get(`${store}|${key}|${valueHash}`);
  }
  async putLedger(entry: LedgerEntry): Promise<void> {
    this.ledger.set(`${entry.store}|${entry.key}|${entry.valueHash}`, entry);
  }
}
