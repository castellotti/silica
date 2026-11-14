// The engine: one deployment's stores, fetchers and state, assembled from configuration. Shared
// by every shell (CLI, MCP server, harness plugins).

import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type Clock,
  type CrossLookupResult,
  type DeploymentConfig,
  type DirectoryEntry,
  type Fact,
  isSound,
  type ListedCandidate,
  type ListedHint,
  LookupError,
  type LookupRequest,
  type LookupResult,
  type LookupStore,
  lookup,
  matchListed,
  mergeLookups,
  resolveScope,
  type StoreAdapter,
  type StoreConfig,
  type StoreEntry,
  sha256Hex,
  type Verdict,
  verifyFact,
} from "@silica/core";
import {
  type AddressPolicy,
  FileFetcher,
  GitFetcher,
  HttpFetcher,
  type Resolver,
} from "@silica/fetchers";
import { FileStateStore } from "@silica/state-file";
import { type DirectoryListing, OkfStore, parseYaml, type StoreCheck } from "@silica/store-okf";
import { clonePath, ensureClone, refreshClone } from "./clone.ts";
import type { LoadedConfig, ScopeDefaults } from "./config.ts";

/** Fetcher settings that are not part of the deployment file (trust roots, test resolvers). */
export interface FetcherSettings {
  resolve?: Resolver;
  addressAllowed?: AddressPolicy;
  /** Extra trusted certificate authorities (PEM) for the http fetcher. */
  ca?: readonly string[];
  /** The same, as a PEM file, for the git fetcher. */
  caFile?: string;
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
}

export interface CheckedFact {
  key: string;
  title: string;
  verdict: Verdict;
  /** Verified, or validly attested (see `isSound`). */
  ok: boolean;
  /** For an attested fact: when its attestation expires. */
  attestExpires?: string;
}

export interface VerifyReport {
  store: string;
  storeRevision: string;
  /** True when every checked fact is ok, every requested key exists, and `all` checked something. */
  ok: boolean;
  facts: CheckedFact[];
  /** Requested keys the store does not have. */
  unknown: string[];
  /** With `all`: facts that name no verification mode, so there is nothing to check. */
  unchecked: string[];
}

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
  readonly adapter: OkfStore;
  readonly status: StoreStatus;
  readonly #entry: StoreEntry;
  readonly #build: (config: StoreConfig, root: string) => LookupStore["fetchers"];
  #fetchers: { allow: string; fetchers: LookupStore["fetchers"] } | undefined;
  #refreshing: Promise<void> | undefined;
  #refused = false;

  constructor(
    entry: StoreEntry,
    root: string,
    build: (config: StoreConfig, root: string) => LookupStore["fetchers"],
    origin: { directory: string } | undefined = undefined,
  ) {
    this.#entry = entry;
    this.#build = build;
    this.adapter = new OkfStore({ id: entry.id, root });
    this.status = {
      id: entry.id,
      root,
      managed: entry.path === undefined,
      state: "available",
      origin: origin ? "directory" : "configured",
      ...(origin ? { directory: origin.directory } : {}),
    };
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
      search: async (query, limit) => snapshot.search(query, limit),
      getFact: async (key) => snapshot.getFact(key),
      listFacts: async function* (filter) {
        for (const fact of snapshot.listFacts()) {
          if (filter?.concept === undefined || fact.concept === filter.concept) yield fact;
        }
      },
      revision: async () => snapshot.revision,
      applyChange: (change) => store.applyChange(change),
    };
    return { adapter: view, config, fetchers: this.#fetchers.fetchers };
  }

  get entryRemote(): string | undefined {
    return this.#entry.remote;
  }

  get entryBranch(): string | undefined {
    return this.#entry.branch;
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
    if (this.#refused) return Promise.resolve();
    this.#refreshing ??= (async () => {
      try {
        if (this.status.managed) {
          if (this.#entry.remote === undefined) return;
          await ensureClone(this.status.root, this.#entry.remote, this.#entry.branch);
          await refreshClone(this.status.root, this.#entry.branch);
          this.status.lastRefresh = clock.now().toISOString();
        } else if (!(await stat(this.status.root)).isDirectory()) {
          throw new Error("the path is not a directory");
        }
        delete this.status.refreshError;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        this.status.refreshError =
          code === "ENOENT"
            ? "the path does not exist"
            : e instanceof Error
              ? e.message
              : String(e);
      } finally {
        this.status.state = (await readable(this.status)) ? "available" : "unreachable";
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
        status.problem = e instanceof Error ? e.message : String(e);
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
      } catch {
        status.state = "unreachable";
        this.listings = [];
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
  readonly #defaults: ScopeDefaults;
  readonly #stateDir: string;
  readonly #allowLocalRemotes: boolean;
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
    this.#allowLocalRemotes = options.allowLocalRemotes ?? false;
    this.state = new FileStateStore({ dir: options.stateDir });
    const settings = options.fetchers ?? {};
    const egress = options.config.egress?.allow;
    const gitCache = join(options.stateDir, "git-cache");
    const github = options.config.credentials.github;
    const credentials =
      github && "tokenEnv" in github ? [{ host: "github.com", env: github.tokenEnv }] : [];
    // Fetchers measure the deadline with the engine's clock, like the verifier.
    const clock = this.#clock;
    const now = () => clock.now().getTime();
    this.#build = (config, root) => {
      const allow = { allow: config.sources.allow, now, ...(egress ? { egress } : {}) };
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
    this.#stores = options.config.stores.map(
      (entry) =>
        new StoreRuntime(entry, entry.path ?? clonePath(options.stateDir, entry.id), this.#build),
    );
    this.#directories = options.config.directories.map(
      (entry) => new DirectoryRuntime(entry, options.stateDir),
    );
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
    const timer = setInterval(() => void work(), refreshDelay(ms));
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
    this.#sync = this.#sync.then(async () => {
      const listed: ListedStore[] = [];
      const clashes: Clash[] = [];
      const started: StoreRuntime[] = [];
      const claimed = new Map<string, string>();
      for (const dir of this.#directories) {
        for (const entry of dir.listings) {
          const here = this.#stores.find((s) => s.status.id === entry.id);
          if (here?.status.origin === "configured" || claimed.has(entry.id)) {
            // The same store in the deployment and in a directory is no clash.
            if (here && here.status.origin === "configured" && isSameStore(here, entry)) continue;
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
          if (here) continue; // cloned by an earlier sync
          if (dir.entry.autoClone) {
            const runtime = new StoreRuntime(
              {
                id: entry.id,
                remote: entry.remote,
                ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
              },
              clonePath(this.#stateDir, entry.id),
              this.#build,
              { directory: dir.entry.remote },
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
      this.#listed = listed;
      this.#clashes = clashes;
      await Promise.all(started.map((s) => s.refresh(this.#clock)));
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

  #deps(store: LookupStore, listed?: readonly ListedCandidate[]) {
    const egress = this.config.egress?.allow;
    return {
      store,
      ...(egress ? { egress } : {}),
      // The verifier does not wait for verdict-cache writes; track them for settled().
      state: {
        getVerdict: (...args: Parameters<FileStateStore["getVerdict"]>) =>
          this.state.getVerdict(...args),
        putVerdict: (...args: Parameters<FileStateStore["putVerdict"]>) =>
          this.#track(this.state.putVerdict(...args)),
        recordGap: (...args: Parameters<FileStateStore["recordGap"]>) =>
          this.state.recordGap(...args),
        count: (...args: Parameters<FileStateStore["count"]>) => this.state.count(...args),
      },
      clock: this.#clock,
      parseYaml: yamlForExtract,
      capabilities: { llm: false, write: "disabled" },
      defer: (writes: Promise<void>) => void this.#track(writes),
      ...(listed ? { listed } : {}),
    };
  }

  async #lookupIn(
    runtime: StoreRuntime,
    request: LookupRequest,
    expiresAt: number,
    listed?: readonly ListedCandidate[],
  ): Promise<LookupResult> {
    return lookup(request, this.#deps(await runtime.lookupStore(), listed), { expiresAt });
  }

  /**
   * One lookup in one store: the named store, or the default, or the only store; `deadlineMs`
   * defaults to the deployment's `deadlineMs`. Several candidate stores are an error: use
   * {@link Engine.lookupAny}. The answer does not wait for the lookup's state writes (gap,
   * counters); {@link Engine.settled} does.
   */
  async lookup(request: LookupRequest, deadlineMs?: number): Promise<LookupResult> {
    const store = this.#one(request.store);
    const expiresAt = this.#clock.now().getTime() + (deadlineMs ?? this.config.deadlineMs);
    // Without an explicit store, a query nothing answered may point at a listed store.
    const listed = request.store === undefined ? this.#candidates() : undefined;
    return this.#lookupIn(store, request, expiresAt, listed);
  }

  /**
   * A lookup in the store(s) the call is about: one store gives a {@link LookupResult}; several
   * (no store named, no default) are all searched and the answers merged into a
   * {@link CrossLookupResult}, each hit labelled with its store. Gaps and counters are recorded
   * per store.
   */
  async lookupAny(
    request: LookupRequest,
    deadlineMs?: number,
  ): Promise<LookupResult | CrossLookupResult> {
    const stores = this.#select(request.store);
    if (stores.length === 1) return this.lookup(request, deadlineMs);
    const expiresAt = this.#clock.now().getTime() + (deadlineMs ?? this.config.deadlineMs);
    const results = await Promise.all(stores.map((s) => this.#lookupIn(s, request, expiresAt)));
    const hints = request.store === undefined ? matchListed(request.query, this.#candidates()) : [];
    return mergeLookups(results, hints, { llm: false, write: "disabled" });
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
    const unchecked: string[] = [];
    if (request.facts === "all") {
      facts = all.filter((f) => f.mode !== undefined);
      for (const f of all) if (f.mode === undefined) unchecked.push(f.key);
    } else {
      facts = [];
      for (const key of new Set(request.facts)) {
        const fact = byKey.get(key);
        if (fact) facts.push(fact);
        else unknown.push(key);
      }
    }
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
    const checked = await mapLimited(facts, VERIFY_CONCURRENCY, async (fact) => {
      const deadline = { expiresAt: this.#clock.now().getTime() + limit };
      const verdict = await verifyFact(fact, deps, deadline);
      const out: CheckedFact = { key: fact.key, title: fact.title, verdict, ok: isSound(verdict) };
      if (fact.attest) out.attestExpires = fact.attest.expires;
      return out;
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

  /** The conformance check of one store (default: see {@link Engine.lookup}). */
  async check(store?: string): Promise<StoreCheck & { store: string }> {
    const runtime = this.#one(store);
    return { store: runtime.status.id, ...(await runtime.adapter.check()) };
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

/** The store a directory entry describes is the one configured here: same remote and branch. */
function isSameStore(runtime: StoreRuntime, entry: DirectoryListing): boolean {
  return runtime.entryRemote === entry.remote && runtime.entryBranch === entry.branch;
}

/** `work` over `items`, at most `limit` at a time; results in input order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
