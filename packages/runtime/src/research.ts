// The gap worker and inline research. A `Researcher` is a replaceable adapter that proposes
// findings; this module never writes what it returns. Every finding goes through the submit gate
// (C.8), which fetches the cited source itself, and only what the gate accepts changes a store.

import {
  buildBrief,
  type Clock,
  type Deadline,
  type Finding,
  type GapRecord,
  type GapStatus,
  type InlineGap,
  type LookupFact,
  type LookupStore,
  parseFindings,
  type ResearchBrief,
  type Researcher,
  type StateStore,
  type StoreUpdate,
  sourceHost,
  sourceResource,
} from "@castellotti/core";
import type { SubmitRequest, SubmitResult } from "./submit.ts";

/** Research runs on one gap before it is given up (until it is asked about again). */
export const MAX_GAP_ATTEMPTS = 3;
/** Gaps one run looks at when the caller does not say. */
export const DEFAULT_RESEARCH_LIMIT = 10;
export const MAX_RESEARCH_LIMIT = 100;
/** Time one gap gets in a batch run, adapter and gate together. */
export const RESEARCH_GAP_DEADLINE_MS = 300_000;
/** An adapter that ignores its deadline is cut off this long after it. */
const ADAPTER_GRACE_MS = 2_000;
/** Nearby concept titles given to the adapter. */
const NEARBY = 8;

export interface ResearchDeps {
  store: LookupStore;
  researcher: Researcher;
  /** The submit gate, for this store. */
  submit(request: SubmitRequest): Promise<SubmitResult>;
  clock: Clock;
}

/** What became of one gap in a run. */
export interface GapResult {
  id: string;
  store: string;
  terms: string[];
  /** The status the gap has now. */
  status: GapStatus;
  /** One plain sentence. */
  detail: string;
  /** Findings the adapter returned. */
  findings: number;
  /** What the gate said to each finding, in order. */
  results: Array<
    Pick<SubmitResult, "outcome" | "reason" | "detail" | "key" | "mode" | "storeUpdate">
  >;
  /** For `needs-allowlist`: the host the store would have to allow. */
  host?: string;
}

export interface ResearchReport {
  store: string;
  gaps: GapResult[];
  /** Open gaps this run did not get to (the limit, or the time). */
  remaining: number;
  /** Why nothing was researched, when that is not for lack of gaps. */
  note?: string;
}

const oneLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim().slice(0, 300);

/** Runs the adapter within the deadline. Its answer is read as findings; nothing else is taken. */
async function ask(
  deps: ResearchDeps,
  brief: ResearchBrief,
  deadline: Deadline,
  grace = ADAPTER_GRACE_MS,
): Promise<{ ok: true; findings: Finding[] } | { ok: false; error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const wait = Math.max(0, deadline.expiresAt - deps.clock.now().getTime()) + grace;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The research adapter ran out of time.")), wait);
    });
    const raw = await Promise.race([deps.researcher.research(brief, deadline), timeout]);
    const parsed = parseFindings(raw);
    return parsed.ok
      ? parsed
      : { ok: false, error: `The adapter's answer was refused: ${parsed.error}` };
  } catch (e) {
    return { ok: false, error: `The research adapter failed: ${oneLine(e)}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function briefFor(deps: ResearchDeps, gap: InlineGap): Promise<ResearchBrief> {
  const nearby: string[] = [];
  try {
    const hits = await deps.store.adapter.search(gap.terms.join(" "), NEARBY * 2);
    for (const hit of hits) {
      const fact = await deps.store.adapter.getFact(hit.key);
      if (fact && !nearby.includes(fact.title)) nearby.push(fact.title);
      if (nearby.length >= NEARBY) break;
    }
  } catch {
    // Orientation only; the adapter works without it.
  }
  return buildBrief({
    store: deps.store.adapter.id,
    gapId: gap.id,
    terms: gap.terms,
    ...(gap.concept !== undefined ? { concept: gap.concept } : {}),
    ...(gap.key !== undefined ? { key: gap.key } : {}),
    nearby,
    allow: deps.store.config.sources.allow,
  });
}

/** Sends each finding through the gate; `left` gives the ms remaining when the time is bounded. */
async function submitAll(
  deps: ResearchDeps,
  gap: InlineGap,
  findings: readonly Finding[],
  left?: () => number,
): Promise<GapResult["results"]> {
  const out: GapResult["results"] = [];
  const target = gap.key ?? gap.concept;
  for (const finding of findings) {
    const ms = left?.();
    if (ms !== undefined && ms <= 0) break;
    let result: SubmitResult;
    try {
      result = await deps.submit({
        store: deps.store.adapter.id,
        gapId: gap.id,
        ...(target !== undefined ? { target } : {}),
        value: finding.value,
        source: finding.source,
        ...(finding.extract ? { extract: finding.extract } : {}),
        ...(ms !== undefined ? { deadlineMs: ms } : {}),
      });
    } catch (e) {
      out.push({ outcome: "rejected", reason: "invalid", detail: oneLine(e) });
      continue;
    }
    out.push({
      outcome: result.outcome,
      ...(result.reason ? { reason: result.reason } : {}),
      detail: result.detail,
      ...(result.key ? { key: result.key } : {}),
      ...(result.mode ? { mode: result.mode } : {}),
      ...(result.storeUpdate ? { storeUpdate: result.storeUpdate } : {}),
    });
    // One change per gap: the first the gate takes is the answer.
    if (result.outcome === "accepted" || result.outcome === "no-change") break;
  }
  return out;
}

const landed = (u: StoreUpdate | undefined): boolean =>
  u?.status === "pr-opened" || u?.status === "merged";
const waiting = (u: StoreUpdate | undefined): boolean =>
  u?.status === "recipe" || u?.status === "queued";

/**
 * Inline research for a lookup (C.6 step 4): the adapter gets what is left of the lookup's
 * deadline, and what the gate accepts comes back as facts. Never throws; a failure is no facts.
 */
export function inlineResearch(
  deps: ResearchDeps,
  state?: Pick<StateStore, "setGapStatus">,
): (gap: InlineGap, deadline: Deadline) => Promise<LookupFact[]> {
  return async (gap, deadline) => {
    try {
      const left = () => deadline.expiresAt - deps.clock.now().getTime();
      if (left() <= 0) return [];
      const asked = await ask(deps, await briefFor(deps, gap), deadline, 0);
      if (!asked.ok) return [];
      const results = await submitAll(deps, gap, asked.findings, left);
      const facts: LookupFact[] = [];
      for (const [i, r] of results.entries()) {
        const finding = asked.findings[i];
        if (r.outcome !== "accepted" || finding === undefined || r.key === undefined) continue;
        facts.push({
          key: r.key as LookupFact["key"],
          title: gap.title ?? gap.concept ?? "Research",
          value: finding.value,
          verdict: {
            level: r.mode === "derived" ? "re-derived" : "unchanged",
            verified: true,
            detail:
              "Found by research, then checked by Silica against the source it cites before the change was proposed to the store.",
            source: { id: "research", resource: sourceResource(finding.source) },
            checkedAt: deps.clock.now().toISOString(),
            cached: false,
          },
          ...(r.storeUpdate ? { storeUpdate: r.storeUpdate } : {}),
        });
      }
      // A change that landed settles the gap the lookup recorded, so a batch run skips it.
      if (state && results.some((r) => r.outcome === "accepted" && landed(r.storeUpdate))) {
        await state.setGapStatus(gap.id, "resolved").catch(() => undefined);
      }
      return facts;
    } catch {
      return [];
    }
  };
}

type GapState = Pick<StateStore, "listGaps" | "setGapStatus">;

/**
 * Drains the store's open gaps, most asked first: marks one in progress, asks the adapter, sends
 * each finding through the gate, and settles the gap. A gap that fails the gate stays open until
 * {@link MAX_GAP_ATTEMPTS} runs have been spent on it; one whose source is on a host the store
 * does not allow becomes `needs-allowlist`. Gaps that name no concept or fact are skipped: there
 * is nowhere to put a value.
 */
export async function researchGaps(
  deps: ResearchDeps,
  state: GapState,
  options: { limit?: number; deadlineMs?: number } = {},
): Promise<ResearchReport> {
  const storeId = deps.store.adapter.id;
  const asked = Math.trunc(options.limit ?? DEFAULT_RESEARCH_LIMIT);
  const limit = Math.min(
    MAX_RESEARCH_LIMIT,
    Number.isNaN(asked) ? DEFAULT_RESEARCH_LIMIT : Math.max(0, asked),
  );
  const open = (await state.listGaps({ store: storeId, status: "open" }))
    .filter((g) => g.concept !== undefined || g.key !== undefined)
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
  const gaps: GapResult[] = [];
  for (const gap of open.slice(0, limit)) {
    gaps.push(await researchOne(deps, state, gap, options.deadlineMs ?? RESEARCH_GAP_DEADLINE_MS));
  }
  return { store: storeId, gaps, remaining: Math.max(0, open.length - limit) };
}

async function researchOne(
  deps: ResearchDeps,
  state: GapState,
  gap: GapRecord,
  deadlineMs: number,
): Promise<GapResult> {
  const attempts = (gap.attempts ?? 0) + 1;
  const base = { id: gap.id, store: gap.store, terms: gap.terms };
  const settle = async (
    status: GapStatus,
    detail: string,
    findings: number,
    results: GapResult["results"],
    host?: string,
  ): Promise<GapResult> => {
    // A gap whose status cannot be written is still reported; the next run looks at it again.
    await state
      .setGapStatus(gap.id, status, { attempts, ...(host !== undefined ? { host } : {}) })
      .catch(() => undefined);
    return { ...base, status, detail, findings, results, ...(host !== undefined ? { host } : {}) };
  };
  // Failed: back to open, or given up after the last attempt.
  const failed = (detail: string, findings: number, results: GapResult["results"]) =>
    attempts >= MAX_GAP_ATTEMPTS
      ? settle("abandoned", `${detail} Given up after ${attempts} attempts.`, findings, results)
      : settle("open", detail, findings, results);

  // If the claim cannot be written, skip the gap rather than lose the run's other reports.
  const claimed = await state
    .setGapStatus(gap.id, "in-progress", { attempts })
    .then(() => true)
    .catch(() => false);
  if (!claimed) {
    return {
      ...base,
      status: gap.status,
      detail: "The gap could not be marked in progress; it was skipped.",
      findings: 0,
      results: [],
    };
  }
  const deadline = { expiresAt: deps.clock.now().getTime() + deadlineMs };
  const inline: InlineGap = {
    id: gap.id,
    terms: gap.terms,
    ...(gap.concept !== undefined ? { concept: gap.concept } : {}),
    ...(gap.key !== undefined ? { key: gap.key } : {}),
  };
  const asked = await ask(deps, await briefFor(deps, inline), deadline);
  if (!asked.ok) return failed(asked.error, 0, []);
  if (asked.findings.length === 0) return failed("The adapter found nothing.", 0, []);
  const results = await submitAll(deps, inline, asked.findings);
  const taken = results.find((r) => r.outcome === "accepted" || r.outcome === "no-change");
  if (taken) {
    if (taken.outcome === "no-change" || landed(taken.storeUpdate)) {
      return settle("resolved", taken.detail, asked.findings.length, results);
    }
    if (waiting(taken.storeUpdate)) {
      return settle(
        "in-progress",
        "The change is waiting to be made.",
        asked.findings.length,
        results,
      );
    }
    // The gate accepted it but nothing was written (writes are off): the gap is still open.
    return settle(
      "open",
      "The value was accepted but not written.",
      asked.findings.length,
      results,
    );
  }
  // A refusal for the allowlist is for a person to resolve: say which host.
  // Only when every finding was refused for that reason alone; otherwise the sources may be wrong.
  const refused = results.findIndex((r) => r.reason === "source-not-allowed");
  const onlyAllowlist =
    results.length === asked.findings.length &&
    results.every((r) => r.reason === "source-not-allowed");
  const finding = refused >= 0 && onlyAllowlist ? asked.findings[refused] : undefined;
  const host = finding ? sourceHost(finding.source) : undefined;
  if (host !== undefined) {
    return settle(
      "needs-allowlist",
      `The source is on ${host}, which the allowlist does not include.`,
      asked.findings.length,
      results,
      host,
    );
  }
  return failed(
    results[0]?.detail ?? "No finding passed the gate.",
    asked.findings.length,
    results,
  );
}
