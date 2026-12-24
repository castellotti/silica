// The engine: one deployment's stores, fetchers and state, assembled from configuration. Shared
// by every shell (CLI, MCP server, harness plugins).

import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type AllowRule,
  type AttestationCounts,
  attestationCounts,
  attestFields,
  type Clock,
  type Confirmer,
  type CrossLookupResult,
  type DeploymentConfig,
  type DirectoryEntry,
  disabledWriter,
  type Fact,
  type GapRecord,
  governed,
  isSound,
  type ListedCandidate,
  type ListedHint,
  LookupError,
  type LookupRequest,
  type LookupResult,
  type LookupStore,
  lookup,
  matchListedAll,
  mergeLookups,
  type Researcher,
  resolvePolicy,
  resolveScope,
  type Shell,
  type StoreAdapter,
  type StoreConfig,
  type StoreEntry,
  searchesOf,
  sha256Hex,
  timeOf,
  type UpstreamRepo,
  upstreamAllowRule,
  type Verdict,
  verifyFact,
  type WritePolicy,
  type Writer,
  withinProblem,
} from "@castellotti/core";
import {
  type AddressPolicy,
  FileFetcher,
  GitFetcher,
  HttpFetcher,
  type Resolver,
} from "@castellotti/fetchers";
import { FileStateStore } from "@castellotti/state-file";
import {
  type BundleStore,
  type DirectoryListing,
  OkfStore,
  parseYaml,
  type StoreCheck,
} from "@castellotti/store-okf";
import {
  bundlePrefix,
  defaultBranch,
  localGitWriter,
  recipeWriter,
  remoteUrl,
} from "@castellotti/writers";
import { type ClaimRequest, type ClaimResult, checkClaim } from "./claim.ts";
import { type CloneOptions, cloneOrigin, clonePath, ensureClone, refreshClone } from "./clone.ts";
import type { LoadedConfig, ScopeDefaults } from "./config.ts";
import { type GenerateReport, type GenerateRequest, generate } from "./generate.ts";
import { mapLimited } from "./map-limited.ts";
import { type PinContext, type PinReport, type PinRequest, pinFacts } from "./pin.ts";
import { type PromoteRequest, type PromoteResult, promote } from "./promote.ts";
import { inlineResearch, type ResearchReport, researchGaps } from "./research.ts";
import { chatResearcher } from "./research-chat.ts";
import { credentialNames, harnessResearcher } from "./research-harness.ts";
import { FormatStore } from "./store-format.ts";
import { type SubmitRequest, type SubmitResult, submit } from "./submit.ts";
import {
  forgeWriter,
  type ProposeRequest,
  type ProposeResult,
  proposeUpstream,
  type UpstreamContext,
  upstreamWriter,
} from "./upstream.ts";

/** Fetcher settings that are not part of the deployment file (trust roots, test resolvers). */
export interface FetcherSettings {
  resolve?: Resolver;
  addressAllowed?: AddressPolicy;
  /** Extra trusted certificate authorities (PEM) for the http fetcher. */
  ca?: readonly string[];
  /** The same, as a PEM file, for the git fetcher. */
  caFile?: string;
}

const WRITER_KINDS = {
  local: "local-git",
  recipe: "recipe",
  bot: "github",
  disabled: "disabled",
} as const;

/** What one lookup may be told to do differently from the engine's own settings. */
export interface LookupOptions {
  /** Propose no change to any store, whatever its write settings. */
  readOnly?: boolean;
  /** Record no gap and no count (default true). */
  record?: boolean;
}

/**
 * Refuses searches or a `within` outside their limits before any store is read, so the refusal is
 * the answer whichever store would have failed first (the core lookup checks them again).
 */
function checkRequest(request: LookupRequest): void {
  searchesOf(request);
  const problem = withinProblem(request.within ?? []);
  if (problem !== undefined) throw new LookupError(problem);
}

/** The gap record a lookup that records nothing hands back; it is never stored. */
function untracked(gap: { store: string; terms: string[] }, day: string): GapRecord {
  return {
    id: "",
    store: gap.store,
    terms: gap.terms,
    firstSeen: day,
    lastSeen: day,
    count: 0,
    status: "open",
  };
}

export interface EngineOptions extends LoadedConfig {
  clock?: Clock;
  fetchers?: FetcherSettings;
  /** Which store a call is about when it names none (see `resolveScope`). */
  defaults?: ScopeDefaults;
  /**
   * Let a directory entry point at a local path or any other remote. Off by default: a directory
   * is shared content, and a listed remote must not make this machine clone one of its own
   * repositories. For tests.
   */
  allowLocalRemotes?: boolean;
  /** What runs Silica; sets the write defaults (see `resolvePolicy`). Default `cli`. */
  shell?: Shell;
  /**
   * Shows a proposed change and returns whether to make it. Without it a store that asks before
   * writing (`write.confirm: interactive`) is never written to.
   */
  confirm?: Confirmer;
  /**
   * Never write to a store, whatever its `write` settings say (the hooks of a harness plugin look
   * things up and must not change anything). Lookups still return the live value of a drifted
   * fact, with the store update `disabled`.
   */
  readOnly?: boolean;
  /**
   * Looks into gaps: what a lookup does inline (for a store with `research.inline`) and what
   * {@link Engine.research} does for the open gaps. Everything it finds goes through the submit
   * gate; without one a lookup only records the gap.
   */
  researcher?: Researcher;
  /** Waits for `ms` milliseconds; replaced in tests of the retry in {@link Engine.verify}. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * For tests: what reads an upstream repository's file and what writes to it, in place of the
   * git fetcher and the repository's writer. The write policy still applies.
   */
  upstream?: Partial<Pick<UpstreamContext, "fetch" | "writer">>;
}

/**
 * `available`: cloned (or a readable directory) and served. `unreachable`: the clone or the path
 * failed with this instance's rights; `refreshError` says why and nothing of it is served. (A
 * store whose refresh failed but whose last good clone is still there stays `available`, with the
 * error and the time of its last successful refresh shown.) A store a directory lists but this
 * instance has not added is `listed` (see {@link ListedStore}).
 */
export type StoreState = "available" | "unreachable";

export interface StoreStatus {
  id: string;
  root: string;
  /** Whether Silica owns the clone (configured by `remote`). */
  managed: boolean;
  state: StoreState;
  /** Where the store comes from: the deployment, or a directory with `autoClone`. */
  origin: "configured" | "directory";
  /** The remote of the directory that listed the store (origin `directory`). */
  directory?: string;
  /** Date and time of the last successful refresh of a managed clone. */
  lastRefresh?: string;
  /** The revision observed at the last successful refresh or check. */
  revision?: string;
  /** Why the store is unreachable, or why the last refresh failed. */
  refreshError?: string;
}

/** A store a directory lists that this instance has not added: known, not served. */
export interface ListedStore extends ListedHint {
  state: "listed";
  branch?: string;
  format: "okf" | "obsidian";
  tags: string[];
  /** The remote of the directory that lists it. */
  directory: string;
}

export interface DirectoryStatus {
  remote: string;
  branch?: string;
  autoClone: boolean;
  state: StoreState;
  /** Stores it lists. */
  entries: number;
  lastRefresh?: string;
  /** Why it is unreachable, why the last refresh failed, or what is wrong with its content. */
  problem?: string;
}

/** A directory entry that this instance ignores because another store has its id. */
export interface Clash {
  id: string;
  /** The remote of the directory whose entry is ignored. */
  directory: string;
  message: string;
}

export interface VerifyRequest {
  /** Fact keys to check, or `all` for every fact that names a verification mode. */
  facts: readonly string[] | "all";
  /** Store id; default: the first store. */
  store?: string;
  /** Time limit for each fact; default: the deployment's `deadlineMs`. */
  deadlineMs?: number;
  /**
   * Changes a fact before it is checked (for `verify-pr`: a source in the store's own repository
   * is read from the revision under review).
   */
  rewrite?: (fact: Fact) => Fact;
}

export interface CheckedFact {
  key: string;
  title: string;
  verdict: Verdict;
  /** Verified, or validly attested (see `isSound`). */
  ok: boolean;
  /** For an attested fact: when its attestation expires. */
  attestExpires?: string;
  /** For an attested fact: where the person said it, when the attestation records it. */
  attestRef?: string;
  /** For a current attestation that lapses within `LAPSING_DAYS`: in how many days. */
  attestLapsesInDays?: number;
  /**
   * The source could not be reached the first time, so the fact was checked once more after a
   * short wait; `verdict` and `ok` are those of the second attempt.
   */
  retried?: true;
}

export interface VerifyReport {
  store: string;
  storeRevision: string;
  /** True when every checked fact is ok, every requested key exists, and `all` checked something. */
  ok: boolean;
  facts: CheckedFact[];
  /** Requested keys the store does not have. */
  unknown: string[];
  /** With `all`: facts that name no verification mode, so there is nothing to check, and why. */
  unchecked: UncheckedFact[];
}

/** Why a fact was not checked: its locus holds the placeholder, does not exist, or it has no mode. */
export type UncheckedReason = "placeholder" | "absent" | "no-mode";

export interface UncheckedFact {
  key: string;
  reason: UncheckedReason;
}

/** Why a fact with no mode is not checked: what its locus holds comes first. */
function uncheckedReason(fact: Fact): UncheckedReason {
  return fact.state === "present" ? "no-mode" : fact.state;
}

/**
 * How long `verify` waits after a fact's source was unreachable before it tries that fact once
 * more. A short outage or a rate limit often clears by then; a longer one is for the next run.
 */
export const VERIFY_RETRY_DELAY_MS = 2000;

const SYSTEM_SLEEP = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Facts one `verify` call checks at the same time. */
const VERIFY_CONCURRENCY = 8;

const SYSTEM_CLOCK: Clock = { now: () => new Date() };

/** Longest delay a Node timer accepts; longer ones fire after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The refresh timer's delay: the configured interval, at most {@link MAX_TIMER_MS}. */
export function refreshDelay(intervalMs: number): number {
  return Math.min(intervalMs, MAX_TIMER_MS);
}

/** YAML for `json-pointer` extraction, with the store's parser settings. */
function yamlForExtract(text: string): unknown {
  const parsed = parseYaml(text);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

class StoreRuntime {
  readonly adapter: BundleStore;
  readonly status: StoreStatus;
  readonly #entry: StoreEntry;
  readonly #build: (config: StoreConfig, root: string) => LookupStore["fetchers"];
  #fetchers: { allow: string; fetchers: LookupStore["fetchers"] } | undefined;
  #refreshing: Promise<void> | undefined;
  #refused = false;
  /** Why the store is set aside for now (its directory no longer lists it); may be lifted. */
  #held: string | undefined;
  readonly #clone: CloneOptions;

  constructor(
    entry: StoreEntry,
    root: string,
    build: (config: StoreConfig, root: string) => LookupStore["fetchers"],
    origin: { directory: string; httpsOnly: boolean } | undefined = undefined,
  ) {
    this.#entry = entry;
    this.#build = build;
    this.#clone = { httpsOnly: origin?.httpsOnly ?? false };
    this.adapter = new FormatStore({ id: entry.id, root });
    this.status = {
      id: entry.id,
      root,
      managed: entry.path === undefined,
      // A store a directory lists is not served until its first refresh has cloned it.
      state: origin ? "unreachable" : "available",
      origin: origin ? "directory" : "configured",
      ...(origin ? { directory: origin.directory } : {}),
      ...(origin ? { refreshError: "not cloned yet" } : {}),
    };
  }

  /** Whether the store is the one at this remote and branch. */
  sameListing(remote: string, branch: string | undefined): boolean {
    return this.#entry.remote === remote && this.#entry.branch === branch;
  }

  /** Sets the store aside (or, with undefined, serves it again) until its directory lists it. */
  hold(reason: string | undefined, clock: Clock): Promise<void> {
    if (this.#refused || this.#held === reason) return Promise.resolve();
    this.#held = reason;
    if (reason === undefined) return this.refresh(clock);
    this.status.state = "unreachable";
    this.status.refreshError = reason;
    return Promise.resolve();
  }

  /** Marks the store unreachable without trying: the reason is shown to the user. */
  refuse(reason: string): void {
    this.#refused = true;
    this.status.state = "unreachable";
    this.status.refreshError = reason;
  }

  /**
   * The store as the pipeline needs it, read once: revision, config, search and facts all come
   * from one snapshot. Fetchers are rebuilt when the allowlist changes.
   */
  async lookupStore(): Promise<LookupStore> {
    const snapshot = await this.adapter.snapshot();
    const { config } = snapshot;
    const allow = JSON.stringify(config.sources.allow);
    if (this.#fetchers?.allow !== allow) {
      this.#fetchers = { allow, fetchers: this.#build(config, this.status.root) };
    }
    const store = this.adapter;
    const view: StoreAdapter = {
      id: store.id,
      search: async (query, limit, filter) => snapshot.search(query, limit, filter),
      getFact: async (key) => snapshot.getFact(key),
      listFacts: async function* (filter) {
        for (const fact of snapshot.listFacts()) {
          if (filter?.concept === undefined || fact.concept === filter.concept) yield fact;
        }
      },
      revision: async () => snapshot.revision,
      applyChange: (change) => store.applyChange(change),
      applyChanges: (changes) => store.applyChanges(changes),
    };
    return { adapter: view, config, fetchers: this.#fetchers.fetchers };
  }

  /** The refresh interval of a managed store, if it has one. */
  get refreshMs(): number | undefined {
    const ms = this.#entry.refresh;
    return this.status.managed && ms !== undefined && ms > 0 ? ms : undefined;
  }

  /**
   * Makes the store ready and records what was observed: a managed store is cloned if needed and
   * fetched (one refresh at a time); a `path` store is only looked at, never modified. Failures
   * are recorded, not thrown.
   */
  refresh(clock: Clock): Promise<void> {
    if (this.#refused || this.#held !== undefined) return Promise.resolve();
    this.#refreshing ??= (async () => {
      try {
        if (this.status.managed) {
          if (this.#entry.remote === undefined) return;
          const { remote, branch } = this.#entry;
          await ensureClone(this.status.root, remote, branch, this.#clone);
          if (
            this.status.origin === "directory" &&
            (await cloneOrigin(this.status.root)) !== remote
          ) {
            // The clone is of a remote the directory no longer lists for this id.
            this.refuse(
              `the clone in ${this.status.root} is of another remote than the directory lists; remove it to clone again`,
            );
            return;
          }
          await refreshClone(this.status.root, branch, this.#clone);
          this.status.lastRefresh = clock.now().toISOString();
        } else if (!(await stat(this.status.root)).isDirectory()) {
          throw new Error("the path is not a directory");
        }
        delete this.status.refreshError;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        this.status.refreshError = code === "ENOENT" ? "the path does not exist" : errorMessage(e);
      } finally {
        if (!this.#refused) {
          this.status.state = (await readable(this.status)) ? "available" : "unreachable";
        }
        if (this.status.state === "available") {
          const revision = await this.adapter.revision().catch(() => undefined);
          if (revision !== undefined) this.status.revision = revision;
        }
        this.#refreshing = undefined;
      }
    })();
    return this.#refreshing;
  }
}

/** Whether the store's files are there to read: a clone has `.git`, a path store is a directory. */
async function readable(status: StoreStatus): Promise<boolean> {
  try {
    if (status.managed) await access(join(status.root, ".git"));
    else if (!(await stat(status.root)).isDirectory()) return false;
    return true;
  } catch {
    return false;
  }
}

/** How often a directory is fetched again while the engine runs. */
export const DIRECTORY_REFRESH_MS = 60 * 60_000;

/** A directory: an ordinary store (managed clone) whose concepts list other stores. */
class DirectoryRuntime {
  readonly status: DirectoryStatus;
  readonly entry: DirectoryEntry;
  readonly root: string;
  listings: DirectoryListing[] = [];
  #refreshing: Promise<void> | undefined;

  constructor(entry: DirectoryEntry, stateDir: string) {
    this.entry = entry;
    this.root = join(
      stateDir,
      "directories",
      sha256Hex(`${entry.remote}\0${entry.branch ?? ""}`).slice(0, 16),
    );
    this.status = {
      remote: entry.remote,
      ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
      autoClone: entry.autoClone,
      state: "available",
      entries: 0,
    };
  }

  /** Clones or fetches the directory and reads its entries. Failures are recorded, not thrown. */
  refresh(clock: Clock): Promise<void> {
    this.#refreshing ??= (async () => {
      const { status } = this;
      try {
        await ensureClone(this.root, this.entry.remote, this.entry.branch);
        await refreshClone(this.root, this.entry.branch);
        status.lastRefresh = clock.now().toISOString();
        delete status.problem;
      } catch (e) {
        status.problem = errorMessage(e);
      }
      try {
        await access(join(this.root, ".git"));
        status.state = "available";
        const snapshot = await new OkfStore({ id: "directory", root: this.root }).snapshot();
        if (snapshot.config.role !== "directory") {
          this.listings = [];
          status.problem = "this store is not a directory (its role is not 'directory')";
        } else {
          this.listings = snapshot.listings();
        }
      } catch (e) {
        status.state = "unreachable";
        this.listings = [];
        status.problem ??= errorMessage(e);
      } finally {
        status.entries = this.listings.length;
        this.#refreshing = undefined;
      }
    })();
    return this.#refreshing;
  }
}

/** A directory entry's remote may be cloned automatically only if it is an https URL. */
export function isHttpsRemote(remote: string): boolean {
  return /^https:\/\/[^/\s@]+\//i.test(remote);
}

export class Engine {
  readonly config: DeploymentConfig;
  readonly state: FileStateStore;
  readonly #clock: Clock;
  readonly #stores: StoreRuntime[];
  readonly #directories: DirectoryRuntime[];
  readonly #build: (config: StoreConfig, root: string) => LookupStore["fetchers"];
  readonly #fetchersFor: (sources: readonly AllowRule[], root: string) => LookupStore["fetchers"];
  readonly #defaults: ScopeDefaults;
  readonly #stateDir: string;
  readonly #shell: Shell;
  readonly #confirm: Confirmer | undefined;
  readonly #readOnly: boolean;
  readonly #researcher: Researcher | undefined;
  readonly #allowLocalRemotes: boolean;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #upstream: EngineOptions["upstream"];
  readonly #timers: NodeJS.Timeout[] = [];
  /** State writes of lookups that have already answered. */
  readonly #writes = new Set<Promise<void>>();
  #listed: ListedStore[] = [];
  #clashes: Clash[] = [];
  #sync: Promise<void> = Promise.resolve();

  private constructor(options: EngineOptions) {
    this.config = options.config;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    this.#defaults = options.defaults ?? {};
    this.#stateDir = options.stateDir;
    this.#shell = options.shell ?? "cli";
    this.#confirm = options.confirm;
    this.#readOnly = options.readOnly ?? false;
    this.#allowLocalRemotes = options.allowLocalRemotes ?? false;
    this.#sleep = options.sleep ?? SYSTEM_SLEEP;
    this.#upstream = options.upstream;
    this.state = new FileStateStore({ dir: options.stateDir });
    const settings = options.fetchers ?? {};
    const egress = options.config.egress?.allow;
    const gitCache = join(options.stateDir, "git-cache");
    const github = options.config.credentials.github;
    const gitlab = options.config.credentials.gitlab;
    const credentials = [
      ...(github && "tokenEnv" in github ? [{ host: "github.com", env: github.tokenEnv }] : []),
      ...(gitlab
        ? ["gitlab.com", ...(gitlab.hosts ?? [])].map((h) => ({
            host: h.toLowerCase(),
            env: gitlab.tokenEnv,
          }))
        : []),
    ];
    // Fetchers measure the deadline with the engine's clock, like the verifier.
    const clock = this.#clock;
    const now = () => clock.now().getTime();
    const fetchersFor = (sources: readonly AllowRule[], root: string): LookupStore["fetchers"] => {
      const allow = { allow: sources, now, ...(egress ? { egress } : {}) };
      const address = {
        ...(settings.resolve ? { resolve: settings.resolve } : {}),
        ...(settings.addressAllowed ? { addressAllowed: settings.addressAllowed } : {}),
      };
      return {
        file: new FileFetcher({ ...allow, base: root }),
        git: new GitFetcher({
          ...allow,
          ...address,
          cacheDir: gitCache,
          credentials,
          ...(settings.caFile ? { caFile: settings.caFile } : {}),
        }),
        http: new HttpFetcher({
          ...allow,
          ...address,
          ...(settings.ca ? { ca: settings.ca } : {}),
        }),
      };
    };
    this.#fetchersFor = fetchersFor;
    this.#build = (config, root) => fetchersFor(config.sources.allow, root);
    this.#researcher =
      options.researcher ?? this.#configuredResearcher(options.config, fetchersFor);
    this.#stores = options.config.stores.map(
      (entry) =>
        new StoreRuntime(entry, entry.path ?? clonePath(options.stateDir, entry.id), this.#build),
    );
    this.#directories = options.config.directories.map(
      (entry) => new DirectoryRuntime(entry, options.stateDir),
    );
  }

  /** The research adapter the deployment file asks for, if any. */
  #configuredResearcher(
    config: DeploymentConfig,
    fetchersFor: (allow: readonly AllowRule[], root: string) => LookupStore["fetchers"],
  ): Researcher | undefined {
    const { adapter, harness, chat } = config.research;
    if (adapter === "harness" && harness !== undefined) {
      return harnessResearcher({
        harness,
        withhold: credentialNames(config),
        clock: this.#clock,
      });
    }
    if (adapter === "chat" && chat !== undefined) {
      return chatResearcher({
        chat,
        clock: this.#clock,
        fetchers: (allow) => fetchersFor(allow, this.#stateDir),
      });
    }
    return undefined;
  }

  /**
   * Assembles the engine: clones managed stores and directories that are missing, reads the
   * directories, clones the stores they list when `autoClone` is on, and starts the refresh
   * timers. A store or directory that cannot be reached is reported in {@link Engine.stores} and
   * {@link Engine.directories}, not thrown.
   */
  static async start(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options);
    await Promise.all([
      ...engine.#stores.map((s) => s.refresh(engine.#clock)),
      ...engine.#directories.map((d) => d.refresh(engine.#clock)),
    ]);
    await engine.#syncDirectories();
    for (const store of engine.#stores) engine.#schedule(store);
    for (const dir of engine.#directories) {
      engine.#timer(async () => {
        await dir.refresh(engine.#clock);
        await engine.#syncDirectories();
      }, DIRECTORY_REFRESH_MS);
    }
    return engine;
  }

  #timer(work: () => Promise<void>, ms: number): void {
    const timer = setInterval(() => void work().catch(() => undefined), refreshDelay(ms));
    timer.unref();
    this.#timers.push(timer);
  }

  #schedule(store: StoreRuntime): void {
    const ms = store.refreshMs;
    if (ms !== undefined) this.#timer(() => store.refresh(this.#clock), ms);
  }

  /**
   * Works out which listed stores are `listed` (known, not served), which are cloned because
   * their directory has `autoClone`, and which entries are ignored because another store has
   * their id. A store configured here wins over a directory entry; the first directory wins over
   * later ones. Runs one at a time.
   */
  #syncDirectories(): Promise<void> {
    this.#sync = this.#sync
      .catch(() => undefined)
      .then(async () => {
        const listed: ListedStore[] = [];
        const clashes: Clash[] = [];
        const started: StoreRuntime[] = [];
        const restored: Array<Promise<void>> = [];
        const claimed = new Map<string, string>();
        for (const dir of this.#directories) {
          for (const entry of dir.listings) {
            const here = this.#stores.find((s) => s.status.id === entry.id);
            if (here?.status.origin === "configured" || claimed.has(entry.id)) {
              // The same store in the deployment and in a directory is no clash.
              if (
                here &&
                here.status.origin === "configured" &&
                here.sameListing(entry.remote, entry.branch)
              )
                continue;
              const other = claimed.get(entry.id);
              clashes.push({
                id: entry.id,
                directory: dir.entry.remote,
                message:
                  here?.status.origin === "configured"
                    ? `the store '${entry.id}' configured here is used; the entry of this directory is ignored`
                    : `the store '${entry.id}' is already listed by ${other}; this entry is ignored`,
              });
              continue;
            }
            claimed.set(entry.id, dir.entry.remote);
            if (here) {
              // Cloned by an earlier sync: it is served only while the directory lists what was cloned.
              if (!here.sameListing(entry.remote, entry.branch)) {
                here.refuse(
                  "the directory now lists this store at another remote or branch; remove the clone to follow it",
                );
              } else {
                restored.push(here.hold(undefined, this.#clock));
              }
              continue;
            }
            if (dir.entry.autoClone) {
              const runtime = new StoreRuntime(
                {
                  id: entry.id,
                  remote: entry.remote,
                  ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
                },
                clonePath(this.#stateDir, entry.id),
                this.#build,
                { directory: dir.entry.remote, httpsOnly: !this.#allowLocalRemotes },
              );
              if (!this.#allowLocalRemotes && !isHttpsRemote(entry.remote)) {
                runtime.refuse("the directory lists a remote that is not an https URL; not cloned");
              }
              this.#stores.push(runtime);
              started.push(runtime);
            } else {
              const hint: ListedStore = {
                state: "listed",
                id: entry.id,
                title: entry.title,
                access: entry.access,
                audience: entry.audience,
                remote: entry.remote,
                format: entry.format,
                tags: entry.tags,
                directory: dir.entry.remote,
              };
              if (entry.description !== undefined) hint.description = entry.description;
              if (entry.branch !== undefined) hint.branch = entry.branch;
              listed.push(hint);
            }
          }
        }
        // A store cloned from a directory that has stopped listing it is no longer served.
        for (const s of this.#stores) {
          const from = s.status.origin === "directory" ? s.status.directory : undefined;
          if (from === undefined || claimed.get(s.status.id) !== undefined) continue;
          const dirs = this.#directories.filter((d) => d.entry.remote === from);
          if (dirs.length > 0 && dirs.every((d) => d.status.state === "available")) {
            s.hold("its directory no longer lists this store", this.#clock);
          }
        }
        this.#listed = listed;
        this.#clashes = clashes;
        await Promise.all([...restored, ...started.map((s) => s.refresh(this.#clock))]);
        for (const s of started) this.#schedule(s);
      });
    return this.#sync;
  }

  /**
   * The stores a call is about. With an explicit id, that store. Without one: the default
   * (`SILICA_STORE`, the project file, the registry's active store, the only store), else every
   * available store. A store that is listed, unreachable or unknown is an error with its reason.
   */
  #select(argument: string | undefined): StoreRuntime[] {
    const scope = resolveScope({
      ...(argument !== undefined ? { argument } : {}),
      ...this.#defaults,
      stores: this.#stores.map((s) => s.status.id),
    });
    if (scope === undefined) {
      const available = this.#stores.filter((s) => s.status.state === "available");
      if (available.length > 0) return available;
      const down = this.#stores
        .map((s) => `${s.status.id}: ${s.status.refreshError ?? "unreachable"}`)
        .join("; ");
      throw new LookupError(
        this.#stores.length === 0
          ? "No store is configured."
          : `No store is available here (${down}).`,
      );
    }
    return scope.ids.map((id) => {
      const store = this.#stores.find((s) => s.status.id === id);
      if (store === undefined) {
        const listed = this.#listed.find((l) => l.id === id);
        throw new LookupError(
          listed
            ? `Store ${id} is listed in a directory but is not available here (access: ${listed.access}).`
            : `Unknown store: ${id}.`,
        );
      }
      if (store.status.state === "unreachable") {
        throw new LookupError(
          `Store ${id} is unreachable: ${store.status.refreshError ?? "unknown reason"}.`,
        );
      }
      return store;
    });
  }

  /** The one store a call is about; several are an error (they must be named). */
  #one(argument: string | undefined): StoreRuntime {
    const stores = this.#select(argument);
    const [only] = stores;
    if (only === undefined || stores.length > 1) {
      throw new LookupError(
        `Several stores are available (${stores.map((s) => s.status.id).join(", ")}); name one with --store.`,
      );
    }
    return only;
  }

  /** Listed stores that could answer a query, for the hint when no store has a fact for it. */
  #candidates(): ListedCandidate[] {
    return this.#listed.map((l) => ({
      id: l.id,
      title: l.title,
      ...(l.description !== undefined ? { description: l.description } : {}),
      access: l.access,
      audience: l.audience,
      remote: l.remote,
      tags: l.tags,
    }));
  }

  #deps(
    store: LookupStore,
    writer: Writer,
    credit: boolean,
    listed?: readonly ListedCandidate[],
    record = true,
  ) {
    const egress = this.config.egress?.allow;
    return {
      store,
      ...(egress ? { egress } : {}),
      // The verifier does not wait for verdict-cache writes; track them for settled(). A lookup
      // that records nothing leaves no gap and no count behind (verdicts are still cached).
      state: {
        getVerdict: (...args: Parameters<FileStateStore["getVerdict"]>) =>
          this.state.getVerdict(...args),
        putVerdict: (...args: Parameters<FileStateStore["putVerdict"]>) =>
          this.#track(this.state.putVerdict(...args)),
        recordGap: (...args: Parameters<FileStateStore["recordGap"]>) =>
          record ? this.state.recordGap(...args) : Promise.resolve(untracked(args[0], args[1])),
        count: (...args: Parameters<FileStateStore["count"]>) =>
          record ? this.state.count(...args) : Promise.resolve(),
      },
      clock: this.#clock,
      parseYaml: yamlForExtract,
      capabilities: { llm: false, write: writer.kind },
      repair: { writer, ledger: this.state, credit },
      defer: (writes: Promise<void>) => void this.#track(writes),
      ...(listed ? { listed } : {}),
    };
  }

  /**
   * The writer of a store under its policy (see `resolvePolicy`): what `write.mode` and the shell's
   * defaults allow, asking first where the store asks. The writer is built only when a change is
   * actually proposed, so a lookup with nothing to repair runs no git.
   */
  #writerFor(
    runtime: StoreRuntime,
    store: LookupStore,
    readOnly: boolean,
  ): { writer: Writer; credit: boolean } {
    const policy = this.#policy(store.config.write, readOnly);
    let made: Promise<Writer> | undefined;
    const lazy: Writer = {
      kind: WRITER_KINDS[policy.mode],
      propose: async (req, deadline) => {
        made ??= this.#buildWriter(runtime, policy.mode);
        return (await made).propose(req, deadline);
      },
    };
    return {
      writer: governed(lazy, policy, this.#confirm),
      credit: policy.mode === "bot" && policy.attribution === "credit",
    };
  }

  async #buildWriter(runtime: StoreRuntime, mode: WritePolicy["mode"]): Promise<Writer> {
    const root = runtime.status.root;
    if (mode === "local") {
      return localGitWriter({
        repo: root,
        worktrees: join(this.#stateDir, "worktrees", runtime.status.id),
        now: () => this.#clock.now().getTime(),
      });
    }
    const [prefix, base, remote] = await Promise.all([
      bundlePrefix(root),
      defaultBranch(root),
      remoteUrl(root),
    ]);
    if (mode === "recipe") return recipeWriter({ base, pathPrefix: prefix ?? "" });
    if (mode === "bot") {
      return forgeWriter(remote, {
        credentials: this.config.credentials,
        env: process.env,
        now: () => this.#clock.now().getTime(),
        base,
        pathPrefix: prefix ?? "",
        what: "The store's remote",
      });
    }
    return disabledWriter;
  }

  #expiresAt(deadlineMs: number | undefined): number {
    return this.#clock.now().getTime() + (deadlineMs ?? this.config.deadlineMs);
  }

  async #lookupIn(
    runtime: StoreRuntime,
    request: LookupRequest,
    expiresAt: number,
    listed?: readonly ListedCandidate[],
    options: LookupOptions = {},
  ): Promise<LookupResult> {
    const readOnly = options.readOnly ?? this.#readOnly;
    const store = await runtime.lookupStore();
    const { writer, credit } = this.#writerFor(runtime, store, readOnly);
    const research = this.#inlineResearch(store, readOnly);
    const deps = this.#deps(store, writer, credit, listed, options.record ?? true);
    return lookup(request, research ? { ...deps, research } : deps, { expiresAt });
  }

  /** The write policy of a store for this engine (see `resolvePolicy`). */
  #policy(write: StoreConfig["write"], readOnly = this.#readOnly): WritePolicy {
    return resolvePolicy(
      readOnly ? { ...write, mode: "disabled" } : write,
      this.#shell,
      this.#confirm !== undefined,
    );
  }

  /**
   * Inline research for a store, when there is an adapter, the store allows it, and a change could
   * be written at all (research that cannot be recorded is not worth its cost).
   */
  #inlineResearch(
    store: LookupStore,
    readOnly: boolean,
  ): ReturnType<typeof inlineResearch> | undefined {
    if (this.#researcher === undefined || !store.config.research.inline) return undefined;
    if (!this.#policy(store.config.write, readOnly).allowed) {
      return undefined;
    }
    return inlineResearch(
      {
        store,
        researcher: this.#researcher,
        submit: (request) => this.submit(request),
        clock: this.#clock,
      },
      this.state,
    );
  }

  /**
   * One lookup in one store: the named store, or the default, or the only store; `deadlineMs`
   * defaults to the deployment's `deadlineMs`. Several candidate stores are an error: use
   * {@link Engine.lookupAny}. The answer does not wait for the lookup's state writes (gap,
   * counters); {@link Engine.settled} does.
   */
  async lookup(
    request: LookupRequest,
    deadlineMs?: number,
    options: LookupOptions = {},
  ): Promise<LookupResult> {
    request = withoutEmptyStore(request);
    checkRequest(request);
    const store = this.#one(request.store);
    const expiresAt = this.#expiresAt(deadlineMs);
    // Without an explicit store, a query nothing answered may point at a listed store.
    const listed = request.store === undefined ? this.#candidates() : undefined;
    return this.#lookupIn(store, request, expiresAt, listed, options);
  }

  /**
   * A lookup in the store(s) the call is about: one store gives a {@link LookupResult}; several
   * (no store named, no default) are all searched and the answers merged into a
   * {@link CrossLookupResult}, each hit labelled with its store. Gaps and counters are recorded
   * per store. With `readOnly` this call proposes no change to any store, whatever the store's
   * write settings; with `record: false` it leaves no gap and no count behind either.
   */
  async lookupAny(
    request: LookupRequest,
    deadlineMs?: number,
    options: LookupOptions = {},
  ): Promise<LookupResult | CrossLookupResult> {
    checkRequest(request);
    const stores = this.#select(request.store);
    if (stores.length === 1) return this.lookup(request, deadlineMs, options);
    const expiresAt = this.#expiresAt(deadlineMs);
    // One store that cannot be read must not hide what the others know.
    const settled = await Promise.allSettled(
      stores.map((s) => this.#lookupIn(s, request, expiresAt, undefined, options)),
    );
    const results: LookupResult[] = [];
    const skipped: Array<{ id: string; error: string }> = [];
    settled.forEach((r, i) => {
      const id = (stores[i] as StoreRuntime).status.id;
      if (r.status === "fulfilled") results.push(r.value);
      else skipped.push({ id, error: errorMessage(r.reason) });
    });
    if (results.length === 0) {
      const first = settled[0];
      throw first?.status === "rejected" ? first.reason : new LookupError("No store answered.");
    }
    // An explicit store gives one store (above), so the hints are for an unnamed query.
    const hints = matchListedAll(searchesOf(request), this.#candidates());
    return mergeLookups(results, hints, { llm: false, write: "disabled" }, skipped);
  }

  /**
   * Checks facts against their sources now, for a scheduled drift check: every source is fetched
   * again, no cached verdict is used, and no verdict or counter is written to the state directory (a
   * git source may still fill its fetch cache there). With `all`, a store with no fact to check
   * is not `ok`: a drift check that looked at nothing must not pass.
   */
  async verify(request: VerifyRequest): Promise<VerifyReport> {
    const runtime = this.#one(request.store);
    const store = await runtime.lookupStore();
    const all: Fact[] = [];
    for await (const fact of store.adapter.listFacts()) all.push(fact);
    const byKey = new Map(all.map((f) => [f.key as string, f]));
    let facts: Fact[];
    const unknown: string[] = [];
    const unchecked: UncheckedFact[] = [];
    if (request.facts === "all") {
      facts = all.filter((f) => f.mode !== undefined);
      for (const f of all) {
        if (f.mode === undefined) unchecked.push({ key: f.key, reason: uncheckedReason(f) });
      }
    } else {
      facts = [];
      for (const key of new Set(request.facts)) {
        const fact = byKey.get(key);
        if (fact) facts.push(fact);
        else unknown.push(key);
      }
    }
    if (request.rewrite) facts = facts.map(request.rewrite);
    const egress = this.config.egress?.allow;
    const storeRevision = await store.adapter.revision();
    const deps = {
      store: store.adapter.id,
      storeRevision,
      sources: store.config.sources,
      ...(egress ? { egress } : {}),
      fetchers: store.fetchers,
      clock: this.#clock,
      parseYaml: yamlForExtract,
    };
    const limit = request.deadlineMs ?? this.config.deadlineMs;
    const check = async (fact: Fact, deadline: { expiresAt: number }): Promise<CheckedFact> => {
      const verdict = await verifyFact(fact, deps, deadline);
      return {
        key: fact.key,
        title: fact.title,
        verdict,
        ok: isSound(verdict),
        ...attestFields(fact, timeOf(this.#clock)),
      };
    };
    const attempts = await mapLimited(facts, VERIFY_CONCURRENCY, async (fact) => {
      const deadline = { expiresAt: this.#clock.now().getTime() + limit };
      const first = await check(fact, deadline);
      return { fact, deadline, first, failedAt: this.#clock.now().getTime() };
    });
    // Facts whose source could not be reached get one more try after the rest of the run, at least
    // VERIFY_RETRY_DELAY_MS after they failed and only within the time they had to begin with.
    const checked = await mapLimited(attempts, VERIFY_CONCURRENCY, async (a) => {
      if (a.first.verdict.problem !== "source-unreachable") return a.first;
      const wait = Math.max(0, VERIFY_RETRY_DELAY_MS - (this.#clock.now().getTime() - a.failedAt));
      if (this.#clock.now().getTime() + wait >= a.deadline.expiresAt) return a.first;
      await this.#sleep(wait);
      return { ...(await check(a.fact, a.deadline)), retried: true as const };
    });
    return {
      store: store.adapter.id,
      storeRevision,
      ok:
        unknown.length === 0 &&
        (request.facts !== "all" || checked.length > 0) &&
        checked.every((f) => f.ok),
      facts: checked,
      unknown,
      unchecked,
    };
  }

  /**
   * The submit gate: a value with the source it was found in. Silica fetches the source itself and
   * checks the value against it; a value the source supports becomes a fact and is proposed to the
   * store through its writer, like a repair. Nothing the submitter says about the source is trusted.
   */
  async submit(request: SubmitRequest): Promise<SubmitResult> {
    const context = await this.#pinContext(request.store);
    const runtime = this.#one(request.store);
    const { writer, credit } = this.#writerFor(runtime, context.store, this.#readOnly);
    const day = this.#clock.now().toISOString().slice(0, 10);
    return submit(
      {
        ...context,
        write: context.store.config.write,
        repair: { writer, ledger: this.state },
        credit,
        gaps: {
          list: async () =>
            (await this.state.listGaps({ store: context.storeId })).map((g) => ({
              id: g.id,
              ...(g.concept !== undefined ? { concept: g.concept } : {}),
            })),
          set: (id, status) => this.state.setGapStatus(id, status),
        },
        count: () => this.#track(this.state.count({ deployment: { submits: 1 } }, day)),
        conceptExists: (id) =>
          stat(join(context.okf.root, `${id}.md`)).then(
            () => true,
            () => false,
          ),
      },
      request,
    );
  }

  /**
   * Promotes a person's attested fact to one checked against a source, once the source holds the
   * value (see `promote`): by default where Silica proposed the fact upstream. The change goes out
   * through the store's writer, like a submission.
   */
  async promote(request: PromoteRequest): Promise<PromoteResult> {
    const context = await this.#pinContext(request.store);
    const runtime = this.#one(request.store);
    const { writer } = this.#writerFor(runtime, context.store, this.#readOnly);
    return promote(
      {
        ...context,
        write: context.store.config.write,
        repair: { writer, ledger: this.state },
        proposal: (key) => this.state.getUpstream(context.storeId, key),
      },
      request,
    );
  }

  /** How many repositories the deployment proposes attested facts to (see {@link Engine.propose}). */
  get upstreamRepos(): number {
    return this.config.upstream?.repos.length ?? 0;
  }

  /**
   * Proposes a person's attested fact to a repository the deployment lists, as the caller's edit of
   * one markdown section (see `proposeUpstream`). The file is read with the git fetcher, under the
   * deployment's egress bound, and the change goes out through that repository's writer under the
   * store's write policy. Where it went is kept in the state, for a later promotion.
   */
  async propose(request: ProposeRequest): Promise<ProposeResult> {
    const context = await this.#pinContext(request.store);
    const store = context.store;
    return proposeUpstream(
      {
        storeId: context.storeId,
        okf: context.okf,
        write: store.config.write,
        allowRegex: store.config.sources.allowRegexExtractor,
        repos: this.config.upstream?.repos ?? [],
        egress: context.egress,
        clock: this.#clock,
        parseYaml: context.parseYaml,
        deadlineMs: context.deadlineMs,
        fetch:
          this.#upstream?.fetch ??
          (async (repo, recipe, expiresAt) => {
            // The listing is the repository's allowlist: only it is read, never the store's sources.
            const rule = upstreamAllowRule(repo.repo);
            const git = this.#fetchersFor(rule ? [rule] : [], context.root).git;
            if (git === undefined) {
              return { ok: false, reason: "unreachable", detail: "no git fetcher is available" };
            }
            return git.fetch(recipe, { deadline: { expiresAt } });
          }),
        writer: (repo, base) => this.#upstreamWriter(repo, base, store),
        record: (record) => this.state.putUpstream(record),
      },
      request,
    );
  }

  /**
   * A listed repository's writer under the store's write policy, built when first used. The
   * repository's writer stands in for the store's mode, except that a store that does not write
   * (`write.mode: disabled`, or a read-only Silica) proposes nothing either; whether to ask first
   * is the store's `write.confirm`.
   */
  #upstreamWriter(repo: UpstreamRepo, base: string | undefined, store: LookupStore): Writer {
    const own = this.#policy(store.config.write);
    const mode = repo.writer === "local-git" ? "local" : "bot";
    const asked = this.#policy({ ...store.config.write, mode });
    let policy: WritePolicy = asked;
    if (own.mode === "disabled") {
      policy = {
        ...own,
        reason: "The store does not write, so it proposes nothing upstream either.",
      };
    } else if (!asked.allowed) {
      policy = {
        ...asked,
        reason: "Proposing the change needs your confirmation, and there is no way to ask here.",
      };
    }
    let made: Promise<Writer> | undefined;
    const lazy: Writer = {
      kind: repo.writer,
      propose: async (req, deadline) => {
        const given = this.#upstream?.writer;
        made ??=
          given !== undefined
            ? Promise.resolve(given(repo, base))
            : upstreamWriter(repo, {
                credentials: this.config.credentials,
                env: process.env,
                now: () => this.#clock.now().getTime(),
                worktrees: join(this.#stateDir, "worktrees", "upstream"),
                ...(base !== undefined ? { base } : {}),
              });
        return (await made).propose(req, deadline);
      },
    };
    return governed(lazy, policy, this.#confirm);
  }

  /** Whether a research adapter is configured (see {@link EngineOptions.researcher}). */
  get canResearch(): boolean {
    return this.#researcher !== undefined;
  }

  /**
   * Works through a store's open gaps with the research adapter (see `researchGaps`). Nothing the
   * adapter returns is written except through {@link Engine.submit}. A store that cannot be
   * written to (writes off, or asking with nobody to ask) is not worth researching: the report
   * says so.
   */
  async research(request: {
    store?: string;
    limit?: number;
    deadlineMs?: number;
  }): Promise<ResearchReport> {
    if (this.#researcher === undefined) throw new Error("No research adapter is configured.");
    // A lookup records its gap without making the answer wait; the gaps it opened must be on disk
    // before they are listed.
    await this.settled();
    const runtime = this.#one(request.store);
    const store = await runtime.lookupStore();
    const policy = this.#policy(store.config.write);
    if (!policy.allowed) {
      return {
        store: runtime.status.id,
        gaps: [],
        remaining: 0,
        note: `Nothing was researched: changes cannot be written to this store now (${policy.reason ?? "writes are off"}).`,
      };
    }
    return researchGaps(
      {
        store,
        researcher: this.#researcher,
        submit: (r) => this.submit(r),
        clock: this.#clock,
      },
      this.state,
      {
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.deadlineMs !== undefined ? { deadlineMs: request.deadlineMs } : {}),
      },
    );
  }

  /**
   * Whether a value is supported by the source it names, without writing anything: the read-only
   * half of {@link Engine.submit}. The source is fetched by Silica under the store's allowlist.
   */
  async checkClaim(request: ClaimRequest): Promise<ClaimResult> {
    return checkClaim(await this.#pinContext(request.store), request);
  }

  /**
   * What each store's write settings mean here: the mode and whether a change would be made now
   * (see `resolvePolicy`). A store that cannot be read is left out.
   */
  async writePolicies(): Promise<Array<{ store: string; policy: WritePolicy }>> {
    const out: Array<{ store: string; policy: WritePolicy }> = [];
    for (const runtime of this.#stores) {
      if (runtime.status.state !== "available") continue;
      try {
        const { config } = await runtime.lookupStore();
        out.push({
          store: runtime.status.id,
          policy: this.#policy(config.write),
        });
      } catch {
        // Unreadable now; it has no policy to report.
      }
    }
    return out;
  }

  /**
   * Computes the pins of facts from their sources (see `pinFacts`). With `write`, the pins are
   * written into the store's files in the working tree; nothing is committed. A store that is a
   * managed clone is not written to.
   */
  async pin(request: PinRequest): Promise<PinReport> {
    return pinFacts(await this.#pinContext(request.store), request);
  }

  /**
   * Builds concepts from the sources a generate configuration declares (see `generate`). With
   * `write`, they are written into the store's files in the working tree; nothing is committed.
   */
  async generate(request: GenerateRequest): Promise<GenerateReport> {
    return generate(await this.#pinContext(request.store), request);
  }

  async #pinContext(id: string | undefined): Promise<PinContext> {
    const runtime = this.#one(id);
    return {
      storeId: runtime.status.id,
      root: runtime.status.root,
      managed: runtime.status.managed,
      okf: runtime.adapter,
      store: await runtime.lookupStore(),
      egress: this.config.egress?.allow,
      clock: this.#clock,
      parseYaml: yamlForExtract,
      deadlineMs: this.config.deadlineMs,
      concurrency: VERIFY_CONCURRENCY,
    };
  }

  /** The conformance check of one store (default: see {@link Engine.lookup}). */
  async check(store?: string): Promise<StoreCheck & { store: string }> {
    const runtime = this.#one(store);
    return { store: runtime.status.id, ...(await runtime.adapter.check()) };
  }

  /** How the attested facts of one store stand (default: see {@link Engine.lookup}). */
  async attestations(store?: string): Promise<AttestationCounts> {
    const facts: Fact[] = [];
    for await (const fact of this.#one(store).adapter.listFacts()) facts.push(fact);
    return attestationCounts(facts, timeOf(this.#clock));
  }

  /** Adds a state write to those {@link Engine.settled} waits for; returns it. */
  #track<T>(write: Promise<T>): Promise<T> {
    const done = write.then(
      () => undefined,
      () => undefined,
    );
    this.#writes.add(done);
    void done.then(() => this.#writes.delete(done));
    return write;
  }

  /** Resolves once the state writes of every lookup answered so far have finished. */
  async settled(): Promise<void> {
    while (this.#writes.size > 0) await Promise.all([...this.#writes]);
  }

  /**
   * Refreshes managed stores and directories now (all, or one store by id), then works out the
   * listed stores again.
   */
  async refresh(id?: string): Promise<void> {
    await Promise.all([
      ...this.#stores
        .filter((s) => id === undefined || s.status.id === id)
        .map((s) => s.refresh(this.#clock)),
      ...(id === undefined ? this.#directories.map((d) => d.refresh(this.#clock)) : []),
    ]);
    await this.#syncDirectories();
  }

  /** The stores of the deployment and those cloned from directories, with what was observed. */
  stores(): StoreStatus[] {
    return this.#stores.map((s) => ({ ...s.status }));
  }

  /** Stores a directory lists that this instance has not added: known, not served. */
  listed(): ListedStore[] {
    return this.#listed.map((l) => ({ ...l }));
  }

  directories(): DirectoryStatus[] {
    return this.#directories.map((d) => ({ ...d.status }));
  }

  /** Directory entries ignored because another store has the same id. */
  clashes(): Clash[] {
    return this.#clashes.map((c) => ({ ...c }));
  }

  /** Stops the refresh timers. */
  close(): void {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers.length = 0;
  }
}

/** `store: ""` names no store. */
function withoutEmptyStore(request: LookupRequest): LookupRequest {
  if (request.store !== "") return request;
  const { store: _store, ...rest } = request;
  return rest;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
