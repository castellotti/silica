import type {
  CachedVerdict,
  FactKey,
  Fetched,
  Fetcher,
  FetchFailure,
  Probed,
  StateStore,
  Validation,
} from "@silica/core";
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
