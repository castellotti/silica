// Deterministic repair (pipeline step 3 of C.6): a `derived` fact whose source text changed is
// rewritten to the live value in code, by a change set the store turns into file edits and a
// writer proposes. One change set per fact; the facts one source change drifted in a store go
// out together, as one branch and one pull request. The write ledger makes a repeated lookup a
// no-op and keeps a failed write from being retried at once.

import type { StoreConfig } from "./config.ts";
import { canonicalValue } from "./extract.ts";
import { sha256Hex } from "./hash.ts";
import {
  type Attest,
  attestWithoutTime,
  type ChangeSet,
  type Fact,
  type FactKey,
  type FileEdit,
  type StoreUpdate,
} from "./model.ts";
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
export function slugOf(text: string): string {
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
    return `silica/${slugOf(only.fact.key)}-${sha256Hex(`${only.fact.key}\n${only.liveValue}`).slice(0, 8)}`;
  }
  const lines = drifts.map((d) => `${d.fact.key}\n${sha256Hex(d.liveValue)}`).sort();
  const label = slugOf(only?.fact.sourceId ?? "") || "facts";
  return `silica/${label}-${sha256Hex(lines.join("\n")).slice(0, 8)}`;
}

function shortRev(rev: string | undefined): string {
  return rev === undefined ? "" : ` at ${rev.length > 12 ? rev.slice(0, 12) : rev}`;
}

/**
 * A contributor label: a short plain word (letters, digits, `.`, `_`, `-`; at most 64). Labels come
 * from a token, a login or the person's own configuration, never from a tool's arguments.
 */
export const CONTRIBUTOR_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
    options.contributor !== undefined && CONTRIBUTOR_LABEL.test(options.contributor)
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
  const entries = await Promise.all(
    group.map((drift) => remembered(deps, drift.fact.key, drift.liveValue, now)),
  );
  group.forEach((drift, i) => {
    const entry = entries[i];
    if (entry === undefined) fresh.push(drift);
    else out.set(drift.fact.key, updateOf({ ...entry, detail: REMEMBERED[entry.status] }));
  });
  if (fresh.length === 0) return out;

  const changes = fresh.map((d) => repairChange(deps.store, d, deps.write, now));
  const automerge = deps.write.automerge === "derived-only";
  const text = repairText(fresh, now.toISOString().slice(0, 10), {
    automerge,
    ...(deps.contributor !== undefined ? { contributor: deps.contributor } : {}),
  });
  const proposal = await propose(changes, repairBranch(fresh), text, automerge, deps, deadline);
  for (const drift of fresh) out.set(drift.fact.key, updateOf(proposal));
  await Promise.all(
    fresh.map((drift) => remember(deps, drift.fact.key, drift.liveValue, proposal, now)),
  );
  return out;
}

/** The ledger entry of this fact and value, while it lasts. */
async function remembered(
  deps: RepairDeps,
  key: FactKey,
  value: string,
  now: Date,
): Promise<LedgerEntry | undefined> {
  if (deps.ledger === undefined) return undefined;
  try {
    const entry = await deps.ledger.getLedger(deps.store, key, sha256Hex(value));
    return entry !== undefined && Date.parse(entry.expires) > now.getTime() ? entry : undefined;
  } catch {
    return undefined;
  }
}

async function remember(
  deps: RepairDeps,
  key: FactKey,
  value: string,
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
    key,
    valueHash: sha256Hex(value),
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

/** Computes the edits, checks the texts for privacy and hands the request to the writer. */
async function propose(
  changes: ChangeSet[],
  branch: string,
  text: { commitMessage: string; title: string; body: string },
  automerge: boolean,
  deps: RepairDeps,
  deadline: Deadline,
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
  const request: WriteRequest = { store: deps.store, changes, edits, branch, automerge, ...text };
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

/** What a submission asks the store to take. */
export interface SubmittedChange {
  key: FactKey;
  /** The new value of the locus. */
  value: string;
  change: ChangeSet;
  /** Where it was read, for the pull request text. */
  source: { resource: string; rev?: string };
  /** `derived`, `pinned` or `attested`, as the fact will be checked. */
  mode: string;
  /** For a promotion: the person's word the fact rested on until now. */
  promoted?: Attest;
}

/** The branch of a submission: the fact key and the value, hashed. */
export function submitBranch(key: FactKey, value: string, via = ""): string {
  return `silica/${slugOf(key)}-${sha256Hex(`${key}\n${value}${via ? `\n${via}` : ""}`).slice(0, 8)}`;
}

/**
 * Proposes one submitted change through the writer, once: a submission already proposed (the
 * ledger remembers it) returns what happened the first time. Never throws.
 */
export async function proposeSubmission(
  sub: SubmittedChange,
  deps: RepairDeps,
  deadline: Deadline,
): Promise<StoreUpdate & { failed?: boolean }> {
  const now = deps.clock.now();
  // The ledger and the branch are keyed by the value and where it came from, so a repair or a
  // submission from another source of the same value is a different change. An attestation counts
  // as where it came from (without its time, which differs on every call): a corrected `said` or a
  // renewed date is a new change, not one already proposed.
  const given = sub.change.fact?.attest;
  const vouched =
    given === undefined
      ? ""
      : `\n${sha256Hex(canonicalValue(attestWithoutTime(given)) ?? "").slice(0, 16)}`;
  const via = `${sub.mode}\n${sub.source.resource}${vouched}`;
  const claim = `${sub.value}\n${via}`;
  const known = await remembered(deps, sub.key, claim, now);
  if (known) return updateOf({ ...known, detail: REMEMBERED[known.status] });
  const automerge = false; // A submission came from outside: a person reads it.
  const title =
    sub.promoted !== undefined
      ? `Check ${sub.key} against its source instead of a person's word`
      : `${sub.change.op === "update-fact" ? "Correct" : "Add"} ${sub.key} from a submission`;
  const trailer =
    deps.contributor !== undefined && CONTRIBUTOR_LABEL.test(deps.contributor)
      ? ["", `Contributed-by: ${deps.contributor}`]
      : [];
  const lines = [`- ${sub.key}: ${sub.source.resource}${shortRev(sub.source.rev)}`];
  const credit = deps.write.attribution === "credit";
  const text =
    given !== undefined
      ? attestedText(sub, given, title, trailer, credit)
      : sub.promoted !== undefined
        ? promotedText(sub, sub.promoted, title, lines, trailer, credit)
        : {
            title,
            commitMessage: [
              title,
              "",
              `Checked against the source (${sub.mode}):`,
              ...lines,
              ...trailer,
              "",
            ].join("\n"),
            body: [
              "A client submitted this value with a source. Silica fetched the source itself and checked the",
              `value against it (${sub.mode}) before proposing the change.`,
              "",
              ...lines,
              "",
              "The verify-pr check repeats this from the source before a merge. Auto-merge was not requested.",
              "",
            ].join("\n"),
          };
  const outcome = await propose(
    [sub.change],
    submitBranch(sub.key, sub.value, via),
    text,
    automerge,
    deps,
    deadline,
  );
  // A failure (a spent deadline, a bad change) is not remembered: the caller may try again.
  if (outcome.status === "failed") return { ...updateOf(outcome), failed: true };
  await remember(deps, sub.key, claim, outcome, now);
  return updateOf(outcome);
}

/**
 * The commit message and pull request of a person's word: what it is (not checked against any
 * source), who said it (only where the store credits people), when, where, and their words. The
 * words and the reference are shown as code, so nothing in them is read as markup or as a mention.
 */
function attestedText(
  sub: SubmittedChange,
  attest: Attest,
  title: string,
  trailer: string[],
  credit: boolean,
): { commitMessage: string; title: string; body: string } {
  const day = (at: string) => at.slice(0, 10);
  const facts = [
    `- ${sub.key}`,
    ...(credit ? [`- Attested by: ${attest.by}`] : []),
    `- Attested on ${day(attest.at)}, until ${day(attest.expires)}`,
    ...(attest.ref !== undefined ? [`- Said at: ${inlineCode(attest.ref)}`] : []),
  ];
  const words =
    attest.said === undefined ? [] : ["", "In their words:", "", ...fenced(attest.said)];
  return {
    title,
    commitMessage: [
      title,
      "",
      "A person's word, not checked against a source (attested):",
      ...facts,
      ...trailer,
      "",
    ].join("\n"),
    body: [
      `A person attested this value${sub.change.op === "create-concept" ? ", as a new note" : ""}. Silica did not check it against a`,
      "source: it is served as attested, never as verified, and lapses on the date below.",
      "",
      ...facts,
      ...words,
      "",
      "Read the value before merging: verify-pr only confirms that the attestation is well formed and",
      "current. Auto-merge was not requested.",
      "",
    ].join("\n"),
  };
}

/**
 * The commit message and pull request of a promotion: the fact rested on a person's word, and
 * Silica has now checked the same value against a source, so the attestation is removed.
 */
function promotedText(
  sub: SubmittedChange,
  attest: Attest,
  title: string,
  lines: string[],
  trailer: string[],
  credit: boolean,
): { commitMessage: string; title: string; body: string } {
  const day = (at: string) => at.slice(0, 10);
  const was = [
    ...(credit ? [`- Attested by: ${inlineCode(attest.by)}`] : []),
    `- Attested on ${day(attest.at)}, until ${day(attest.expires)}`,
    ...(attest.ref !== undefined ? [`- Said at: ${inlineCode(attest.ref)}`] : []),
  ];
  return {
    title,
    commitMessage: [
      title,
      "",
      `Checked against the source (${sub.mode}); the attestation is removed:`,
      ...lines,
      ...trailer,
      "",
    ].join("\n"),
    body: [
      "This fact rested on a person's word. Silica fetched the source below itself and found the same",
      `value there (${sub.mode}), so from now on the fact is checked against it and the attestation is`,
      "removed. The section cites the source instead of the person's word; what it rested on is below.",
      "",
      ...lines,
      "",
      "What it rested on:",
      "",
      ...was,
      "",
      "The verify-pr check repeats this from the source before a merge. Auto-merge was not requested.",
      "",
    ].join("\n"),
  };
}

/** Text as inline code, with a backtick fence longer than any run of backticks in it. */
export function inlineCode(text: string): string {
  const fence = "`".repeat(longestRun(text, "`") + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Text as a fenced code block whose fence no line of the text can close. */
export function fenced(text: string): string[] {
  const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
  return [`${fence}text`, ...text.split(/\r\n|\r|\n/), fence];
}

function longestRun(text: string, char: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === char ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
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
