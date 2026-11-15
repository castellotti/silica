// Deterministic repair (pipeline step 3 of C.6): a `derived` fact whose source text changed is
// rewritten to the live value in code, by a change set the store turns into file edits and a
// writer proposes. One change set per fact; the facts one source change drifted in a store go
// out together, as one branch and one pull request. The write ledger makes a repeated lookup a
// no-op and keeps a failed write from being retried at once.

import type { StoreConfig } from "./config.ts";
import { sha256Hex } from "./hash.ts";
import type { ChangeSet, Fact, FactKey, FileEdit, StoreUpdate } from "./model.ts";
import { wholeSeconds } from "./pin.ts";
import type {
  Clock,
  Deadline,
  LedgerEntry,
  StateStore,
  StoreAdapter,
  WriteOutcome,
  WriteRequest,
  Writer,
} from "./ports.ts";
import { assertRecordPrivate, assertTextPrivate } from "./privacy.ts";

/** How long a write is remembered: a failed one is not retried, a made one is not repeated. */
export const DEFAULT_LEDGER_WINDOW_MS = 60 * 60 * 1000;

/** The name Silica writes its own `verified` entries and log entries under. */
const BY = "process:silica";

/** A derived fact whose source text no longer matches it. */
export interface Drift {
  fact: Fact;
  /** The text the source holds now. */
  liveValue: string;
  source: { id: string; resource: string; rev?: string };
  /** When the live value was read, and whether the verification cache supplied it. */
  checked?: { at: string; cached: boolean };
}

export interface RepairDeps {
  store: string;
  adapter: Pick<StoreAdapter, "applyChanges">;
  write: StoreConfig["write"];
  writer: Writer;
  /** Without it nothing is remembered, so every lookup proposes again. */
  ledger?: Pick<StateStore, "getLedger" | "putLedger">;
  clock: Clock;
  ledgerWindowMs?: number;
  /**
   * The label of whoever asked (from the transport), written as a `Contributed-by:` trailer. Set
   * only where the store credits contributors and the writer is a bot; otherwise left out.
   */
  contributor?: string;
}

/** The change that sets a drifted fact to the live value of its source. */
export function repairChange(
  store: string,
  drift: Drift,
  write: StoreConfig["write"],
  at: Date,
): ChangeSet {
  const { fact } = drift;
  return {
    store,
    concept: fact.concept,
    op: "update-fact",
    fact: {
      id: fact.id,
      at: fact.at,
      ...(fact.sourceId !== undefined ? { source: fact.sourceId } : {}),
      ...(fact.mode !== undefined ? { mode: fact.mode } : {}),
      ...(fact.extract !== undefined ? { extract: fact.extract } : {}),
    },
    value: drift.liveValue,
    stamp: { by: BY, at: wholeSeconds(at), verified: true },
    ...(write.log
      ? { log: { kind: "Update" as const, text: `Re-derived ${fact.key} from its source.` } }
      : {}),
  };
}

/** `a/b#c d` → `a-b-c-d`: lowercase letters and digits, single hyphens, at most 40 characters. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

/**
 * The branch of a proposal: `silica/<fact key>-<8 hex of the new value's hash>` for one fact, and
 * `silica/<source id>-<8 hex of the hash of the sorted fact keys and values>` for several. The same
 * drift always gives the same branch, whichever order the facts were found in.
 */
export function repairBranch(drifts: readonly Drift[]): string {
  const [only] = drifts;
  if (only !== undefined && drifts.length === 1) {
    // The key is hashed in, so keys that slug alike (or not at all) keep apart branches.
    return `silica/${slug(only.fact.key)}-${sha256Hex(`${only.fact.key}\n${only.liveValue}`).slice(0, 8)}`;
  }
  const lines = drifts.map((d) => `${d.fact.key}\n${sha256Hex(d.liveValue)}`).sort();
  const label = slug(only?.fact.sourceId ?? "") || "facts";
  return `silica/${label}-${sha256Hex(lines.join("\n")).slice(0, 8)}`;
}

function shortRev(rev: string | undefined): string {
  return rev === undefined ? "" : ` at ${rev.length > 12 ? rev.slice(0, 12) : rev}`;
}

/** Labels come from a token or a login, never from free text: a short plain word or none. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The self-check block: what the proposer itself established, for the reviewer to repeat. */
export function selfCheckReport(drifts: readonly Drift[], automerge: boolean): string {
  const lines = drifts.map((d) => {
    const read = d.checked
      ? `${d.checked.cached ? "from the verification cache" : "read from the source"} at ${d.checked.at}`
      : "read from the source";
    return `- ${d.fact.key}: level re-derived, ${read}; new value hash ${sha256Hex(d.liveValue).slice(0, 12)}`;
  });
  return [
    "Self-report by the proposer (not the independent check):",
    ...lines,
    automerge
      ? "Auto-merge was requested because every change is a re-derived fact."
      : "Auto-merge was not requested.",
  ].join("\n");
}

/** The commit message, the pull request title and its body, from fact keys and sources only. */
export function repairText(
  drifts: readonly Drift[],
  day: string,
  options: { automerge?: boolean; contributor?: string } = {},
): { commitMessage: string; title: string; body: string } {
  const [only] = drifts;
  const title =
    only !== undefined && drifts.length === 1
      ? `Update ${only.fact.key} from its source`
      : `Update ${drifts.length} facts from ${only?.source.resource ?? "their source"}`;
  const lines = drifts.map((d) => `- ${d.fact.key}: ${d.source.resource}${shortRev(d.source.rev)}`);
  const trailer =
    options.contributor !== undefined && LABEL.test(options.contributor)
      ? ["", `Contributed-by: ${options.contributor}`]
      : [];
  const commitMessage = [title, "", "Re-derived from the source:", ...lines, ...trailer, ""].join(
    "\n",
  );
  const body = [
    "These derived facts no longer matched their source. Silica re-derived each from the",
    "source text and replaced the stored value; nothing else was changed.",
    "",
    ...lines,
    "",
    selfCheckReport(drifts, options.automerge ?? false),
    "",
    `Re-derived on ${day}. The verify-pr check repeats this from the source before a merge.`,
    "",
  ].join("\n");
  return { commitMessage, title, body };
}

const REMEMBERED: Record<WriteOutcome["status"], string> = {
  "pr-opened": "this change was already proposed",
  merged: "this change was already merged",
  recipe: "this change was already handed over",
  queued: "this change is already queued",
  disabled: "writing to the store is not enabled",
  failed: "an earlier attempt failed",
};

/** What a lookup says about a write's outcome. */
function updateOf(
  outcome: Pick<WriteOutcome, "status" | "url" | "detail" | "recipe">,
): StoreUpdate {
  if (outcome.status === "failed") {
    return {
      status: "queued",
      detail: `The store could not be updated now (${outcome.detail}); it will not be tried again for a while.`,
    };
  }
  return {
    status: outcome.status,
    ...(outcome.url !== undefined ? { url: outcome.url } : {}),
    detail: outcome.detail,
    ...(outcome.recipe !== undefined ? { recipe: outcome.recipe } : {}),
  };
}

/**
 * Proposes the repairs of the drifted facts of one lookup. Returns, per fact, what happened to the
 * store: facts the store could not take a change for are absent. Never throws: a failure is a
 * `queued` update.
 */
export async function repairDrifted(
  drifts: readonly Drift[],
  deps: RepairDeps,
  deadline: Deadline,
): Promise<Map<FactKey, StoreUpdate>> {
  const out = new Map<FactKey, StoreUpdate>();
  const now = deps.clock.now();
  const groups = new Map<string, Drift[]>();
  for (const drift of drifts) {
    // Facts with no source have nothing in common: each goes out alone.
    const key = drift.fact.sourceId ?? `\0${drift.fact.key}`;
    const group = groups.get(key);
    if (group) group.push(drift);
    else groups.set(key, [drift]);
  }
  await Promise.all(
    [...groups.values()].map(async (group) => {
      const updates = await repairGroup(group, deps, deadline, now);
      for (const [key, update] of updates) out.set(key, update);
    }),
  );
  return out;
}

async function repairGroup(
  group: readonly Drift[],
  deps: RepairDeps,
  deadline: Deadline,
  now: Date,
): Promise<Map<FactKey, StoreUpdate>> {
  const out = new Map<FactKey, StoreUpdate>();
  const fresh: Drift[] = [];
  const entries = await Promise.all(group.map((drift) => remembered(deps, drift, now)));
  group.forEach((drift, i) => {
    const entry = entries[i];
    if (entry === undefined) fresh.push(drift);
    else out.set(drift.fact.key, updateOf({ ...entry, detail: REMEMBERED[entry.status] }));
  });
  if (fresh.length === 0) return out;

  const changes = fresh.map((d) => repairChange(deps.store, d, deps.write, now));
  const proposal = await propose(fresh, changes, deps, deadline, now);
  for (const drift of fresh) out.set(drift.fact.key, updateOf(proposal));
  await Promise.all(fresh.map((drift) => remember(deps, drift, proposal, now)));
  return out;
}

/** The ledger entry of this fact and value, while it lasts. */
async function remembered(
  deps: RepairDeps,
  drift: Drift,
  now: Date,
): Promise<LedgerEntry | undefined> {
  if (deps.ledger === undefined) return undefined;
  try {
    const entry = await deps.ledger.getLedger(
      deps.store,
      drift.fact.key,
      sha256Hex(drift.liveValue),
    );
    return entry !== undefined && Date.parse(entry.expires) > now.getTime() ? entry : undefined;
  } catch {
    return undefined;
  }
}

async function remember(
  deps: RepairDeps,
  drift: Drift,
  outcome: WriteOutcome,
  now: Date,
): Promise<void> {
  // A writer that writes nothing (disabled) or hands the work over as data (recipe) leaves nothing
  // outside Silica to remember, and a repeated lookup must give the recipe again.
  if (deps.ledger === undefined || outcome.status === "disabled" || outcome.status === "recipe")
    return;
  const window = deps.ledgerWindowMs ?? DEFAULT_LEDGER_WINDOW_MS;
  const entry: LedgerEntry = {
    store: deps.store,
    key: drift.fact.key,
    valueHash: sha256Hex(drift.liveValue),
    status: outcome.status,
    ...(outcome.url !== undefined ? { url: outcome.url } : {}),
    expires: wholeSeconds(new Date(now.getTime() + window)),
  };
  try {
    assertRecordPrivate(entry, "ledger", { attribution: deps.write.attribution });
    await deps.ledger.putLedger(entry);
  } catch {
    // State is best effort.
  }
}

/** Computes the edits, builds the texts, checks them for privacy and hands them to the writer. */
async function propose(
  drifts: readonly Drift[],
  changes: ChangeSet[],
  deps: RepairDeps,
  deadline: Deadline,
  now: Date,
): Promise<WriteOutcome> {
  if (deps.clock.now().getTime() >= deadline.expiresAt) {
    return { status: "failed", detail: "the time limit of the lookup was reached" };
  }
  let edits: FileEdit[];
  try {
    edits = await deps.adapter.applyChanges(changes);
  } catch (e) {
    return { status: "failed", detail: `the store cannot take the change: ${messageOf(e)}` };
  }
  if (edits.length === 0) {
    return { status: "failed", detail: "the store already holds this text" };
  }
  const automerge = deps.write.automerge === "derived-only";
  const text = repairText(drifts, now.toISOString().slice(0, 10), {
    automerge,
    ...(deps.contributor !== undefined ? { contributor: deps.contributor } : {}),
  });
  const request: WriteRequest = {
    store: deps.store,
    changes,
    edits,
    branch: repairBranch(drifts),
    automerge,
    ...text,
  };
  try {
    const opts = { attribution: deps.write.attribution };
    assertTextPrivate(request.commitMessage, "commit-message", opts);
    assertTextPrivate(request.title, "commit-message", opts);
    assertTextPrivate(request.body, "pr-body", opts);
    assertRecordPrivate(changes, "change", opts);
    return await deps.writer.propose(request, deadline);
  } catch (e) {
    return { status: "failed", detail: messageOf(e) };
  }
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "unknown error";
}

/** The writer of a store that is read-only: it proposes nothing and says so. */
export const disabledWriter: Writer = {
  kind: "disabled",
  async propose(req) {
    const keys = req.changes.map((c) => `${c.concept}#${c.fact.id}`).join(", ");
    return {
      status: "disabled",
      branch: req.branch,
      detail: `Writing to the store is not enabled, so the store was not updated (proposed: ${req.title}; ${keys}).`,
    };
  },
};
