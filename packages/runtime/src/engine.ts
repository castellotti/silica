// The engine: one deployment's stores, fetchers and state, assembled from configuration. Shared
// by every shell (CLI, MCP server, harness plugins).

import { join } from "node:path";
import {
  type Clock,
  type DeploymentConfig,
  type Fact,
  isSound,
  type LookupRequest,
  type LookupResult,
  type LookupStore,
  lookup,
  pickStore,
  type StoreAdapter,
  type StoreConfig,
  type StoreEntry,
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
import { OkfStore, parseYaml, type StoreCheck } from "@silica/store-okf";
import { clonePath, ensureClone, refreshClone } from "./clone.ts";
import type { LoadedConfig } from "./config.ts";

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
}

export interface StoreStatus {
  id: string;
  root: string;
  /** Whether Silica owns the clone (configured by `remote`). */
  managed: boolean;
  /** Date and time of the last successful refresh of a managed clone. */
  lastRefresh?: string;
  /** Why the last refresh failed, if it did. */
  refreshError?: string;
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

  constructor(
    entry: StoreEntry,
    root: string,
    build: (config: StoreConfig, root: string) => LookupStore["fetchers"],
  ) {
    this.#entry = entry;
    this.#build = build;
    this.adapter = new OkfStore({ id: entry.id, root });
    this.status = { id: entry.id, root, managed: entry.path === undefined };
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

  /** The refresh interval of a managed store, if it has one. */
  get refreshMs(): number | undefined {
    const ms = this.#entry.refresh;
    return this.status.managed && ms !== undefined && ms > 0 ? ms : undefined;
  }

  /** Clones a managed store if needed. */
  async prepare(): Promise<void> {
    if (!this.status.managed || this.#entry.remote === undefined) return;
    await ensureClone(this.status.root, this.#entry.remote, this.#entry.branch);
  }

  /** Fetches a managed store; one refresh at a time. Failures are recorded, not thrown. */
  refresh(clock: Clock): Promise<void> {
    if (!this.status.managed) return Promise.resolve();
    this.#refreshing ??= (async () => {
      try {
        await this.prepare();
        await refreshClone(this.status.root, this.#entry.branch);
        this.status.lastRefresh = clock.now().toISOString();
        delete this.status.refreshError;
      } catch (e) {
        this.status.refreshError = e instanceof Error ? e.message : String(e);
      } finally {
        this.#refreshing = undefined;
      }
    })();
    return this.#refreshing;
  }
}

export class Engine {
  readonly config: DeploymentConfig;
  readonly state: FileStateStore;
  readonly #clock: Clock;
  readonly #stores: StoreRuntime[];
  readonly #timers: NodeJS.Timeout[] = [];
  /** State writes of lookups that have already answered. */
  readonly #writes = new Set<Promise<void>>();

  private constructor(options: EngineOptions) {
    this.config = options.config;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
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
    const build = (config: StoreConfig, root: string): LookupStore["fetchers"] => {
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
        new StoreRuntime(entry, entry.path ?? clonePath(options.stateDir, entry.id), build),
    );
  }

  /**
   * Assembles the engine: clones managed stores that are missing and starts their refresh
   * timers. A store that cannot be cloned is reported in {@link Engine.stores}, not thrown.
   */
  static async start(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options);
    await Promise.all(engine.#stores.map((s) => s.refresh(engine.#clock)));
    for (const store of engine.#stores) {
      const ms = store.refreshMs;
      if (ms === undefined) continue;
      const timer = setInterval(() => void store.refresh(engine.#clock), refreshDelay(ms));
      timer.unref();
      engine.#timers.push(timer);
    }
    return engine;
  }

  /**
   * One lookup; `deadlineMs` defaults to the deployment's `deadlineMs`. The answer does not wait
   * for the lookup's state writes (gap, counters); {@link Engine.settled} does.
   */
  async lookup(request: LookupRequest, deadlineMs?: number): Promise<LookupResult> {
    const store = pickStore(this.#stores, request.store, (s) => s.status.id);
    const egress = this.config.egress?.allow;
    const expiresAt = this.#clock.now().getTime() + (deadlineMs ?? this.config.deadlineMs);
    return lookup(
      request,
      {
        store: await store.lookupStore(),
        ...(egress ? { egress } : {}),
        // The verifier does not wait for verdict-cache writes; track them for settled().
        state: {
          getVerdict: (...args) => this.state.getVerdict(...args),
          putVerdict: (...args) => this.#track(this.state.putVerdict(...args)),
          recordGap: (...args) => this.state.recordGap(...args),
          count: (...args) => this.state.count(...args),
        },
        clock: this.#clock,
        parseYaml: yamlForExtract,
        capabilities: { llm: false, write: "disabled" },
        defer: (writes) => void this.#track(writes),
      },
      { expiresAt },
    );
  }

  /**
   * Checks facts against their sources now, for a scheduled drift check: every source is fetched
   * again, no cached verdict is used, and no verdict or counter is written to the state directory (a
   * git source may still fill its fetch cache there). With `all`, a store with no fact to check
   * is not `ok`: a drift check that looked at nothing must not pass.
   */
  async verify(request: VerifyRequest): Promise<VerifyReport> {
    const runtime = pickStore(this.#stores, request.store, (s) => s.status.id);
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

  /** The conformance check of one store (default: the first). */
  async check(store?: string): Promise<StoreCheck & { store: string }> {
    const runtime = pickStore(this.#stores, store, (s) => s.status.id);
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

  /** Refreshes managed stores now (all, or one by id). */
  async refresh(id?: string): Promise<void> {
    await Promise.all(
      this.#stores
        .filter((s) => id === undefined || s.status.id === id)
        .map((s) => s.refresh(this.#clock)),
    );
  }

  stores(): StoreStatus[] {
    return this.#stores.map((s) => ({ ...s.status }));
  }

  /** Stops the refresh timers. */
  close(): void {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers.length = 0;
  }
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
