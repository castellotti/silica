// The engine: one deployment's stores, fetchers and state, assembled from configuration. Shared
// by every shell (CLI, MCP server, harness plugins).

import { join } from "node:path";
import {
  type Clock,
  type DeploymentConfig,
  type FetchedKind,
  type Fetcher,
  type LookupRequest,
  type LookupResult,
  type LookupStore,
  lookup,
  pickStore,
  type StoreAdapter,
  type StoreConfig,
  type StoreEntry,
} from "@silica/core";
import {
  type AddressPolicy,
  FileFetcher,
  GitFetcher,
  HttpFetcher,
  type Resolver,
} from "@silica/fetchers";
import { FileStateStore } from "@silica/state-file";
import { OkfStore, parseYaml } from "@silica/store-okf";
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
      listFacts: (filter) => store.listFacts(filter),
      revision: async () => snapshot.revision,
      applyChange: (change) => store.applyChange(change),
    };
    return { adapter: view, config, fetchers: this.#fetchers.fetchers };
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
      const fetchers: Partial<Record<FetchedKind, Fetcher>> = {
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
      return fetchers;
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
    for (const [i, entry] of options.config.stores.entries()) {
      const store = engine.#stores[i] as StoreRuntime;
      if (store.status.managed && entry.refresh !== undefined && entry.refresh > 0) {
        const timer = setInterval(
          () => void store.refresh(engine.#clock),
          refreshDelay(entry.refresh),
        );
        timer.unref();
        engine.#timers.push(timer);
      }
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
        stores: [await store.lookupStore()],
        ...(egress ? { egress } : {}),
        state: this.state,
        clock: this.#clock,
        parseYaml: yamlForExtract,
        capabilities: { llm: false, write: "disabled" },
        defer: (writes) => {
          this.#writes.add(writes);
          void writes.finally(() => this.#writes.delete(writes));
        },
      },
      { expiresAt },
    );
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
