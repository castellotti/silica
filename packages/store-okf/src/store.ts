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
import {
  type Bundle,
  type BundleLimits,
  buildBundle,
  DEFAULT_LIMITS,
  type DirectoryListing,
  isBundlePath,
  readSnapshot,
  type Snapshot,
} from "./bundle.ts";
import { blobId, gitHead, gitTree } from "./git.ts";
import type { StoreIssue } from "./issues.ts";

/** One consistent view of the store (see {@link OkfStore.snapshot}). */
export interface OkfSnapshot {
  revision: string;
  config: StoreConfig;
  search(query: string, limit: number): FactHit[];
  getFact(key: FactKey): Fact | undefined;
  /** Every fact, in bundle order. */
  listFacts(): Fact[];
  /** The stores this directory lists (empty unless the store's role is `directory`). */
  listings(): DirectoryListing[];
}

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
 * Reads an OKF bundle as Silica facts. Every call reads the bundle's bytes again; it is parsed
 * and indexed again only when they changed. The revision is:
 *
 * - the `HEAD` commit, when the bundle is inside a git work tree and the files read are exactly
 *   that commit's files (the bytes read are compared with the commit's blobs, so the revision
 *   names the content served even if a commit or an edit lands during the read);
 * - `<HEAD commit>+<content hash>` when they differ (edited, untracked or ignored files);
 * - `sha256:<content hash>` otherwise (not a git work tree, or git is not installed).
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

  /**
   * Everything a lookup reads, from one read of the bundle: its revision, config, search and
   * facts. Use it when several reads must agree (the store may change between separate calls).
   */
  async snapshot(): Promise<OkfSnapshot> {
    const { revision, bundle } = await this.#load();
    return {
      revision,
      config: bundle.config,
      search: (query, limit) => bundle.index.search(query, limit),
      getFact: (key) => bundle.facts.get(key),
      listFacts: () => [...bundle.facts.values()],
      listings: () => bundle.listings,
    };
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
    const commit = (async () => {
      const head = await gitHead(this.root);
      return head === undefined ? undefined : { head, tree: await gitTree(this.root, head) };
    })();
    const [snapshot, git] = await Promise.all([readSnapshot(this.root, this.#limits), commit]);
    const hash = snapshot.contentHash;
    const revision =
      git === undefined
        ? `sha256:${hash}`
        : git.tree !== undefined && matchesTree(snapshot, git.tree, git.head)
          ? git.head
          : `${git.head}+${hash}`;
    const previous = this.#loaded;
    if (previous?.revision === revision) return previous;
    const bundle = previous?.bundle.contentHash === hash ? previous.bundle : buildBundle(snapshot);
    this.#loaded = { revision, bundle };
    return this.#loaded;
  }
}

/** Whether the snapshot holds exactly the commit's bundle files, byte for byte. */
function matchesTree(snapshot: Snapshot, tree: Map<string, string>, commit: string): boolean {
  let expected = 0;
  for (const path of tree.keys()) if (isBundlePath(path, snapshot.exclude)) expected++;
  if (expected !== snapshot.files.length) return false;
  return snapshot.files.every(({ file, bytes }) => tree.get(file) === blobId(bytes, commit));
}
