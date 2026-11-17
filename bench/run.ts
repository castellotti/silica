// Scores the verifier against the labelled cases, with the real `verifyFact` and `buildPin` and
// an in-memory source. Two ways of checking a fact are scored:
//
//   derived  the fact is a verbatim copy of the source region and is compared with it exactly
//            (best level: `re-derived`);
//   pinned   the fact is prose, pinned to the source as it was; the source has since changed, so
//            the pin cannot vouch for it and the term check runs (levels `unchanged` when the
//            region is identical, `terms-present` when the changed region still holds the terms).
//
// Nothing here calls a network or a model: the result is the same on every run.

import {
  buildPin,
  type Fact,
  type Fetched,
  type Fetcher,
  type FetchFailure,
  type FetchFailureReason,
  type Level,
  type Probed,
  type Verdict,
  type VerifyDeps,
  verifyFact,
} from "@silica/core";
import { CASES, type Case, LABELS, type Label } from "./cases.ts";

export const STRATEGIES = ["derived", "pinned"] as const;
/** Labels where the source now says something other than the fact. */
const CONTRADICTED: readonly Label[] = ["value-changed", "negated", "wrong-attribution"];

export type Strategy = (typeof STRATEGIES)[number];

const HEADING = "Facts";
const PATH = "/bench/source.md";
const CLOCK = { now: () => new Date("2026-11-17T12:00:00Z") };
const DEADLINE = { expiresAt: Date.parse("2026-11-17T13:00:00Z") };

const wrap = (region: string): string => `# Notes\n\n## ${HEADING}\n\n${region}\n`;
const body = (now: Case["now"]): string | null =>
  now === null ? null : typeof now === "string" ? wrap(now) : now.doc;

/** A source that serves one text, or fails. */
class Source implements Fetcher {
  readonly kind = "file" as const;
  readonly text: string | null;
  readonly rev: string;
  constructor(text: string | null, rev: string) {
    this.text = text;
    this.rev = rev;
  }
  async probe(): Promise<Probed | FetchFailure> {
    return this.text === null ? gone() : { ok: true, rev: this.rev };
  }
  async fetch(): Promise<Fetched | FetchFailure> {
    return this.text === null
      ? gone()
      : { ok: true, rev: this.rev, text: this.text, mediaType: "text/markdown" };
  }
}

function gone(): FetchFailure {
  const reason: FetchFailureReason = "not-found";
  return { ok: false, reason, detail: "not found" };
}

const deps = (fetcher: Fetcher): VerifyDeps => ({
  store: "bench",
  storeRevision: "bench",
  sources: {
    allow: [{ kind: "file", path: "/bench" }],
    maxAge: { file: 0, git: 0, http: 0 },
    allowRegexExtractor: false,
  },
  fetchers: { file: fetcher },
  clock: CLOCK,
});

function baseFact(c: Case, mode: Strategy): Fact {
  return {
    key: "bench/fact#1" as Fact["key"],
    concept: "bench",
    id: c.id,
    title: c.id,
    at: { body: true },
    state: "present",
    value: c.value ?? c.was,
    source: { kind: "file", path: PATH },
    mode,
    extract: { kind: "md-section", heading: HEADING },
  };
}

export type Outcome =
  | { applicable: true; level: Level; problem: string | undefined; accepted: boolean }
  | { applicable: false; why: string };

/** Whether the verdict lets the fact be shown as checked: a verified level or `terms-present`. */
const accepts = (v: Verdict): boolean => v.verified || v.level === "terms-present";

export async function score(c: Case, strategy: Strategy): Promise<Outcome> {
  const now = body(c.now);
  let fact = baseFact(c, strategy);
  if (strategy === "pinned") {
    const pinned = buildPin({
      fact,
      rev: "r1",
      text: wrap(c.was),
      now: CLOCK.now(),
      extractOptions: { allowRegex: false },
    });
    // A fact that cannot be pinned (nothing checkable in it) cannot be checked this way at all.
    if (!pinned.ok) return { applicable: false, why: pinned.reason };
    fact = { ...fact, pin: pinned.pin };
  }
  const verdict = await verifyFact(fact, deps(new Source(now, "r2")), DEADLINE);
  return {
    applicable: true,
    level: verdict.level,
    problem: verdict.problem,
    accepted: accepts(verdict),
  };
}

export interface Row {
  case: Case;
  outcomes: Record<Strategy, Outcome>;
}

export async function scoreAll(cases: readonly Case[] = CASES): Promise<Row[]> {
  const rows: Row[] = [];
  for (const c of cases) {
    rows.push({
      case: c,
      outcomes: { derived: await score(c, "derived"), pinned: await score(c, "pinned") },
    });
  }
  return rows;
}

/** The 95% Wilson score interval for k of n, as percentages. */
export function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 100];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, (centre - half) * 100), Math.min(100, (centre + half) * 100)];
}

const pct = (k: number, n: number) => (n === 0 ? "n/a" : `${((100 * k) / n).toFixed(0)}%`);
const interval = (k: number, n: number) => {
  const [lo, hi] = wilson(k, n);
  return n === 0 ? "n/a" : `${lo.toFixed(0)}–${hi.toFixed(0)}%`;
};

interface Tally {
  n: number;
  accepted: number;
}

function tally(rows: readonly Row[], strategy: Strategy, label: Label): Tally {
  let n = 0;
  let accepted = 0;
  for (const r of rows) {
    const o = r.outcomes[strategy];
    if (r.case.label !== label || !o.applicable) continue;
    n++;
    if (o.accepted) accepted++;
  }
  return { n, accepted };
}

/** The results as Markdown: what `bench/RESULTS.md` holds. */
export function report(rows: readonly Row[]): string {
  const out: string[] = [];
  out.push("# Benchmark results", "");
  out.push(
    "Generated by `npm run bench`; do not edit. Method and limits: [docs/limitations.md](../docs/limitations.md).",
    "",
  );
  const byLabel = Object.fromEntries(
    LABELS.map((l) => [l, rows.filter((r) => r.case.label === l)]),
  );
  out.push(
    `**${rows.length} cases:** ${LABELS.map((l) => `${byLabel[l]?.length ?? 0} ${l}`).join(", ")}.`,
    "",
  );

  for (const strategy of STRATEGIES) {
    out.push(`## ${strategy}`, "");
    const unpinnable = rows.filter((r) => !r.outcomes[strategy].applicable);
    if (unpinnable.length > 0) {
      out.push(
        `${unpinnable.length} of ${rows.length} cases could not be checked this way at all (the fact has no checkable term to pin) and are left out of the table below.`,
        "",
      );
    }
    out.push("| label | cases | accepted | rate | 95% interval |", "|---|---:|---:|---:|---:|");
    let wrongN = 0;
    let wrongAccepted = 0;
    for (const label of LABELS) {
      const t = tally(rows, strategy, label);
      out.push(
        `| ${label} | ${t.n} | ${t.accepted} | ${pct(t.accepted, t.n)} | ${interval(t.accepted, t.n)} |`,
      );
      if (CONTRADICTED.includes(label)) {
        wrongN += t.n;
        wrongAccepted += t.accepted;
      }
    }
    const s = tally(rows, strategy, "supported");
    const byLevel = new Map<string, number>();
    for (const row of rows) {
      const o = row.outcomes[strategy];
      if (row.case.label === "supported" && o.applicable && o.accepted) {
        byLevel.set(o.level, (byLevel.get(o.level) ?? 0) + 1);
      }
    }
    const lost = tally(rows, strategy, "source-moved");
    const gone = tally(rows, strategy, "source-gone");
    out.push(
      "",
      `- **Supported facts accepted** (the fact is true and was recognised): ${s.accepted} of ${s.n}, ${pct(s.accepted, s.n)} (${interval(s.accepted, s.n)}); by level: ${[...byLevel].map(([l, c]) => `${l} ${c}`).join(", ") || "none"}.`,
      `- **Contradicted facts accepted** (the source now says something else: value-changed, negated, wrong-attribution): ${wrongAccepted} of ${wrongN}, ${pct(wrongAccepted, wrongN)} (${interval(wrongAccepted, wrongN)}).`,
      `- **Moved or unreachable sources accepted**: ${lost.accepted + gone.accepted} of ${lost.n + gone.n}.`,
      "",
    );

    const kinds = new Map<string, Tally>();
    for (const r of rows) {
      const o = r.outcomes[strategy];
      if (!o.applicable || r.case.label === "supported") continue;
      const key = `${r.case.label}: ${r.case.kind}`;
      const t = kinds.get(key) ?? { n: 0, accepted: 0 };
      t.n++;
      if (o.accepted) t.accepted++;
      kinds.set(key, t);
    }
    const leaks = [...kinds].filter(([, t]) => t.accepted > 0);
    if (leaks.length > 0) {
      out.push("Wrong facts accepted, by kind:", "");
      for (const [key, t] of leaks) out.push(`- ${key}: ${t.accepted} of ${t.n}`);
      out.push("");
    }

    const levels = new Map<string, number>();
    for (const r of rows) {
      const o = r.outcomes[strategy];
      if (!o.applicable) continue;
      const key = `${o.level}${o.problem ? ` (${o.problem})` : ""}`;
      levels.set(key, (levels.get(key) ?? 0) + 1);
    }
    out.push("Verdicts given, all cases:", "");
    for (const [key, count] of [...levels].sort((a, b) => b[1] - a[1]))
      out.push(`- ${key}: ${count}`);
    out.push("");
  }
  return `${out.join("\n")}\n`.replace(/\n{3,}/g, "\n\n");
}
