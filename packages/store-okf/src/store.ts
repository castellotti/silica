// The OKF store adapter (read path).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ChangeSet,
  Fact,
  FactHit,
  FactKey,
  FileEdit,
  SearchFilter,
  StoreAdapter,
  StoreConfig,
} from "@castellotti/core";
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
import { applyChangeToConcept, applyLogEntry, ChangeError } from "./write.ts";

const LOG_FILE = "log.md";

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** One consistent view of the store (see {@link OkfStore.snapshot}). */
export interface OkfSnapshot {
  revision: string;
  config: StoreConfig;
  search(query: string, limit: number, filter?: SearchFilter): FactHit[];
  getFact(key: FactKey): Fact | undefined;
  /** Every fact, in bundle order. */
  listFacts(): Fact[];
  /** The stores this directory lists (empty unless the store's role is `directory`). */
  listings(): DirectoryListing[];
}

/**
 * What the engine needs of a store that holds its facts in files: the shared surface of the OKF
 * bundle and of the Obsidian vault (`@castellotti/store-obsidian`).
 */
export interface BundleStore extends StoreAdapter {
  readonly root: string;
  /** The store config (`.silica/config.yaml`); defaults when it is missing or invalid. */
  config(): Promise<StoreConfig>;
  /** Everything a lookup reads, from one read of the store. */
  snapshot(): Promise<OkfSnapshot>;
  /** Conformance check: the format's rules and Silica's own. */
  check(): Promise<StoreCheck>;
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
export class OkfStore implements BundleStore {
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

  async search(query: string, limit: number, filter?: SearchFilter): Promise<FactHit[]> {
    return (await this.#load()).bundle.index.search(query, limit, filter);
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
      search: (query, limit, filter) => bundle.index.search(query, limit, filter),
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

  /** The file edits of one change; see {@link OkfStore.applyChanges}. */
  applyChange(change: ChangeSet): Promise<FileEdit[]> {
    return this.applyChanges([change]);
  }

  /**
   * The edits that make these changes, in order, as the new full text of each file they touch
   * (concept files and, for a change with a `log` entry, `log.md`). Nothing is written: the caller
   * writes `next` or hands the edits to a writer. Later changes see the effect of earlier ones, so
   * several changes to one concept give one edit. A change that would alter nothing gives no edit.
   * Throws {@link ChangeError} for a change that cannot be written.
   */
  async applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]> {
    const config = this.#loaded?.bundle.config ?? (await this.config());
    const files = new Map<string, { previous: string | null; next: string | null }>();
    const text = async (path: string): Promise<string | null> => {
      const known = files.get(path);
      if (known) return known.next;
      const previous = await readText(join(this.root, path));
      files.set(path, { previous, next: previous });
      return previous;
    };
    for (const change of changes) {
      const path = `${change.concept}.md`;
      const before = await text(path);
      const next = applyChangeToConcept(change, before, config);
      if (next === undefined) continue; // nothing changed: nothing to log either
      (files.get(path) as { next: string | null }).next = next;
      if (change.log !== undefined) {
        if (change.stamp === undefined)
          throw new ChangeError("a log entry needs a stamp for its date");
        const log = await text(LOG_FILE);
        const entry = applyLogEntry(log, change.stamp.at.slice(0, 10), change.log);
        (files.get(LOG_FILE) as { next: string | null }).next = entry;
      }
    }
    const edits: FileEdit[] = [];
    for (const [path, { previous, next }] of files) {
      if (next !== null && next !== previous) edits.push({ path, previous, next });
    }
    return edits;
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
