// The OKF store adapter (read path).

import type {
  ChangeSet,
  Fact,
  FactHit,
  FactKey,
  FileEdit,
  StoreAdapter,
  StoreConfig,
} from "@silica/core";
import { type Bundle, type BundleLimits, DEFAULT_LIMITS, loadBundle } from "./bundle.ts";
import { gitDirty, gitHead } from "./git.ts";
import type { StoreIssue } from "./issues.ts";

export interface OkfStoreOptions {
  /** Store id, as configured for the deployment. */
  id: string;
  /** Bundle root directory. */
  root: string;
  limits?: Partial<BundleLimits>;
}

/** What `check()` reports: the store revision and every issue, errors first. */
export interface StoreCheck {
  revision: string;
  errors: StoreIssue[];
  warnings: StoreIssue[];
}

interface Loaded {
  revision: string;
  bundle: Bundle;
}

/**
 * Reads an OKF bundle as Silica facts. The bundle is read on first use and read again whenever
 * its revision changes. The revision is:
 *
 * - the `HEAD` commit, when the bundle is inside a git work tree with no changes under it;
 * - `<HEAD commit>+<content hash>` when files under it differ from `HEAD`;
 * - `sha256:<content hash>` otherwise (not a git work tree, or git is not installed).
 *
 * Outside a clean git work tree every call reads the bundle again to find out whether it changed.
 */
export class OkfStore implements StoreAdapter {
  readonly id: string;
  readonly root: string;
  readonly #limits: BundleLimits;
  #loaded: Loaded | undefined;
  #pending: Promise<Loaded> | undefined;

  constructor(options: OkfStoreOptions) {
    this.id = options.id;
    this.root = options.root;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  async search(query: string, limit: number): Promise<FactHit[]> {
    return (await this.#load()).bundle.index.search(query, limit);
  }

  async getFact(key: FactKey): Promise<Fact | undefined> {
    return (await this.#load()).bundle.facts.get(key);
  }

  async *listFacts(filter?: { concept?: string }): AsyncIterable<Fact> {
    const { bundle } = await this.#load();
    for (const fact of bundle.facts.values()) {
      if (filter?.concept === undefined || fact.concept === filter.concept) yield fact;
    }
  }

  async revision(): Promise<string> {
    return (await this.#load()).revision;
  }

  /** The store config (`.silica/config.yaml`); defaults when it is missing or invalid. */
  async config(): Promise<StoreConfig> {
    return (await this.#load()).bundle.config;
  }

  /** Conformance check: OKF v0.2 rules and Silica's own. */
  async check(): Promise<StoreCheck> {
    const { revision, bundle } = await this.#load();
    return {
      revision,
      errors: bundle.issues.filter((i) => i.severity === "error"),
      warnings: bundle.issues.filter((i) => i.severity === "warning"),
    };
  }

  applyChange(_change: ChangeSet): Promise<FileEdit[]> {
    return Promise.reject(new Error("this OKF store adapter is read-only"));
  }

  /** The current bundle; concurrent callers share one read. */
  #load(): Promise<Loaded> {
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  async #refresh(): Promise<Loaded> {
    const head = await gitHead(this.root);
    const clean = head !== undefined && (await gitDirty(this.root)) === false;
    if (clean && this.#loaded?.revision === head) return this.#loaded;
    const bundle = await loadBundle(this.root, this.#limits);
    const revision = clean
      ? head
      : head !== undefined
        ? `${head}+${bundle.contentHash}`
        : `sha256:${bundle.contentHash}`;
    if (this.#loaded?.revision === revision) return this.#loaded;
    this.#loaded = { revision, bundle };
    return this.#loaded;
  }
}
