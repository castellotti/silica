// Interfaces that adapters implement. Core performs no I/O itself; everything outside goes
// through these ports, injected by the runtime.

import type { AllowRule } from "./config.ts";
import type {
  ChangeSet,
  Extract,
  Fact,
  FactKey,
  FileEdit,
  RecipeOp,
  SourceKind,
  SourceRecipe,
  StoreUpdateStatus,
  Verdict,
} from "./model.ts";

export interface Clock {
  now(): Date;
}

/** An absolute point in time (epoch milliseconds) by which work must finish. */
export interface Deadline {
  readonly expiresAt: number;
}

export interface FactHit {
  key: FactKey;
  score: number;
}

/** What a search is narrowed to. */
export interface SearchFilter {
  /**
   * Concept-path prefixes (see `withinMatcher`): only facts of concepts within one of them are
   * candidates. Absent or empty: every fact.
   */
  within?: readonly string[];
}

export interface StoreAdapter {
  readonly id: string;
  /**
   * Ranked and deterministic. A filter removes candidates and never changes a score: ranking
   * statistics are those of the whole store.
   */
  search(query: string, limit: number, filter?: SearchFilter): Promise<FactHit[]>;
  getFact(key: FactKey): Promise<Fact | undefined>;
  listFacts(filter?: { concept?: string }): AsyncIterable<Fact>;
  /** The store's commit id (or a content hash for non-git directories). */
  revision(): Promise<string>;
  /** Pure edit computation; no git. */
  applyChange(change: ChangeSet): Promise<FileEdit[]>;
  /**
   * The edits of several changes taken together, each applied to the result of the one before.
   * Rejects (naming the change) when the store cannot write one of them.
   */
  applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]>;
}

export interface FetchCtx {
  deadline: Deadline;
}

export type FetchFailureReason =
  | "not-allowed"
  | "unreachable"
  | "not-found"
  | "too-large"
  | "unsupported-media-type"
  | "deadline";

export interface FetchFailure {
  ok: false;
  reason: FetchFailureReason;
  detail: string;
}

export interface Probed {
  ok: true;
  rev: string;
}

export interface Fetched {
  ok: true;
  rev: string;
  text: string;
  mediaType: string;
}

/** The regular files under a directory of a source, for the generator. */
export interface Listed {
  ok: true;
  /** Revision of the listing: the commit for git, a hash of the file names for a directory. */
  rev: string;
  /** Paths relative to the listed directory, `/`-separated, sorted. */
  paths: string[];
  /** True when the listing stopped at the cap. */
  truncated: boolean;
}

export interface Fetcher {
  readonly kind: Exclude<SourceKind, "attested">;
  /**
   * Lists the files under the directory the recipe's `path` names (`.` for a whole repository).
   * Absent on fetchers that cannot list.
   */
  list?(src: SourceRecipe, ctx: FetchCtx): Promise<Listed | FetchFailure>;
  /** Cheap revision check. */
  probe(src: SourceRecipe, ctx: FetchCtx): Promise<Probed | FetchFailure>;
  fetch(src: SourceRecipe, ctx: FetchCtx): Promise<Fetched | FetchFailure>;
}

/**
 * One proposal to a writer: the changes of the facts one source change drifted in a store (one
 * branch, one pull request), their file edits, and the texts the writer sends to the forge. The
 * texts have passed the privacy validator.
 */
export interface WriteRequest {
  store: string;
  /** The repository the change goes to when it is not the store's: an upstream proposal's. */
  repo?: string;
  changes: ChangeSet[];
  edits: FileEdit[];
  branch: string;
  /** Whether the store's policy lets the change merge itself once it passes the check. */
  automerge: boolean;
  commitMessage: string;
  title: string;
  body: string;
}

export interface WriteOutcome {
  status: StoreUpdateStatus | "failed";
  url?: string;
  branch?: string;
  detail: string;
  /** For status `recipe`: the steps the client performs. */
  recipe?: RecipeOp[];
}

export interface Writer {
  readonly kind: "local-git" | "github" | "gitlab" | "recipe" | "disabled";
  /**
   * Idempotent: the same request (same branch) returns the branch or pull request that exists.
   * Must finish by the deadline. A failure is returned as `status: "failed"`, not thrown.
   */
  propose(req: WriteRequest, deadline: Deadline): Promise<WriteOutcome>;
}

export interface CachedVerdict {
  verdict: Verdict;
  /** ISO datetime the verdict was stored. */
  at: string;
  /**
   * Fingerprint of the fact and its pin when the verdict was made. An entry is used only while it
   * matches, so a working-tree edit at the same store revision is re-checked.
   */
  fact: string;
}

/**
 * `needs-allowlist`: research found a source on a host the store does not allow (the gap records
 * the host); a person decides whether to extend the allowlist.
 */
export type GapStatus = "open" | "in-progress" | "resolved" | "abandoned" | "needs-allowlist";

/** A recorded gap. Content-free: normalised terms, dates without time, a count. */
export interface GapRecord {
  id: string;
  store: string;
  terms: string[];
  concept?: string;
  /** The fact the gap is about, when it is one (a placeholder or a fact that is stale). */
  key?: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
  status: GapStatus;
  /** Research runs made on it since it was last opened. */
  attempts?: number;
  /** For `needs-allowlist`: the host name of the source that was refused. */
  host?: string;
}

/** Counts for one fact. `failed`: the fact was returned with a problem. */
export interface FactCountDelta {
  store: string;
  key: FactKey;
  lookups?: number;
  verified?: number;
  failed?: number;
}

/** One update of the counters: the deployment's, and any number of facts'. */
export interface CounterDelta {
  facts?: FactCountDelta[];
  deployment?: { lookups?: number; notCovered?: number; researchNeeded?: number; submits?: number };
}

export interface LedgerEntry {
  store: string;
  key: FactKey;
  valueHash: string;
  status: WriteOutcome["status"];
  url?: string;
  /** ISO datetime after which a failed attempt may be retried. */
  expires: string;
}

/**
 * An upstream proposal of an attested fact, kept in the state so that a later promotion knows where
 * the fact was proposed. Losing it loses only that convenience.
 */
export interface UpstreamRecord {
  store: string;
  key: FactKey;
  repo: string;
  path: string;
  heading: string;
  level: number;
  /** The branch the proposal targets, when one was given or configured. */
  base?: string;
  /** Silica's branch of the proposal. */
  branch: string;
  /** The pull or merge request, once opened. */
  url?: string;
  /** ISO datetime of the proposal. */
  at: string;
}

/**
 * Deployment-local state (not in git). See the state-file package for the JSON implementation.
 * Calls should return promptly: core has no timers, so the verifier cannot bound a hung
 * `getVerdict` (it does not wait for `putVerdict`).
 */
export interface StateStore {
  getVerdict(
    store: string,
    key: FactKey,
    storeRevision: string,
  ): Promise<CachedVerdict | undefined>;
  putVerdict(
    store: string,
    key: FactKey,
    storeRevision: string,
    entry: CachedVerdict,
  ): Promise<void>;
  count(delta: CounterDelta, day: string): Promise<void>;
  recordGap(
    gap: { store: string; terms: string[]; concept?: string; key?: string },
    day: string,
  ): Promise<GapRecord>;
  listGaps(filter?: { store?: string; status?: GapStatus }): Promise<GapRecord[]>;
  /** `attempts` and `host` replace what the record held; leaving `host` out clears it. */
  setGapStatus(
    id: string,
    status: GapStatus,
    extra?: { attempts?: number; host?: string },
  ): Promise<void>;
  getLedger(store: string, key: FactKey, valueHash: string): Promise<LedgerEntry | undefined>;
  putLedger(entry: LedgerEntry): Promise<void>;
}

export interface ResearchBrief {
  store: string;
  gapId: string;
  terms: string[];
  /** The concept (and fact) the answer belongs to, when the gap names one. */
  concept?: string;
  key?: string;
  /** Titles of nearby concepts, for orientation. */
  nearby: string[];
  allowedSources: AllowRule[];
  directive: string;
  /** JSON schema of what the adapter returns: a list of findings. */
  findingsSchema: object;
}

export interface Finding {
  value: string;
  source: SourceRecipe;
  extract?: Extract;
}

export interface Researcher {
  research(brief: ResearchBrief, deadline: Deadline): Promise<Finding[]>;
}
