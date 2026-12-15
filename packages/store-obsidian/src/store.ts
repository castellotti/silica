// The Obsidian vault store adapter.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ChangeSet,
  canonicalValue,
  type Fact,
  type FactHit,
  type FactKey,
  type FileEdit,
  type SearchFilter,
  type StoreConfig,
} from "@castellotti/core";
import {
  type BundleLimits,
  type BundleStore,
  blobId,
  ChangeError,
  DEFAULT_LIMITS,
  gitHead,
  gitTree,
  IssueList,
  type OkfSnapshot,
  type StoreCheck,
} from "@castellotti/store-okf";
import {
  cloneSidecar,
  parseSidecar,
  renderSidecar,
  SIDECAR_FILE,
  type Sidecar,
} from "./sidecar.ts";
import { buildVault, isVaultPath, readVault, type Vault, type VaultSnapshot } from "./vault.ts";
import { applyVaultChange } from "./write.ts";

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export interface VaultStoreOptions {
  /** Store id, as configured for the deployment. */
  id: string;
  /** Vault root directory. */
  root: string;
  limits?: Partial<BundleLimits>;
}

interface Loaded {
  revision: string;
  vault: Vault;
}

/**
 * Reads an Obsidian vault as Silica facts. Every call reads the vault's bytes again; it is parsed
 * and indexed again only when they changed. The revision is the same as for an OKF bundle: the
 * `HEAD` commit when the files read are exactly that commit's, `<commit>+<content hash>` when they
 * differ, `sha256:<content hash>` outside git.
 */
export class VaultStore implements BundleStore {
  readonly id: string;
  readonly root: string;
  readonly #limits: BundleLimits;
  #loaded: Loaded | undefined;
  #pending: Promise<Loaded> | undefined;

  constructor(options: VaultStoreOptions) {
    this.id = options.id;
    this.root = options.root;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  async search(query: string, limit: number, filter?: SearchFilter): Promise<FactHit[]> {
    return (await this.#load()).vault.index.search(query, limit, filter);
  }

  async getFact(key: FactKey): Promise<Fact | undefined> {
    return (await this.#load()).vault.facts.get(key);
  }

  async *listFacts(filter?: { concept?: string }): AsyncIterable<Fact> {
    const { vault } = await this.#load();
    for (const fact of vault.facts.values()) {
      if (filter?.concept === undefined || fact.concept === filter.concept) yield fact;
    }
  }

  async revision(): Promise<string> {
    return (await this.#load()).revision;
  }

  async config(): Promise<StoreConfig> {
    return (await this.#load()).vault.config;
  }

  async snapshot(): Promise<OkfSnapshot> {
    const { revision, vault } = await this.#load();
    return {
      revision,
      config: vault.config,
      search: (query, limit, filter) => vault.index.search(query, limit, filter),
      getFact: (key) => vault.facts.get(key),
      listFacts: () => [...vault.facts.values()],
      listings: () => [],
    };
  }

  async check(): Promise<StoreCheck> {
    const { revision, vault } = await this.#load();
    return {
      revision,
      errors: vault.issues.filter((i) => i.severity === "error"),
      warnings: vault.issues.filter((i) => i.severity === "warning"),
    };
  }

  applyChange(change: ChangeSet): Promise<FileEdit[]> {
    return this.applyChanges([change]);
  }

  /**
   * The edits that make these changes, in order, as the new full text of each file they touch:
   * the notes (only the changed section of each) and the sidecar. Nothing is written. Later
   * changes see the effect of earlier ones, so several changes to one note give one edit. A change
   * that would alter nothing gives no edit. A change's `log` entry and `stamp` do not touch the
   * vault's notes: the stamp is kept in the sidecar and there is no log. Throws `ChangeError` for
   * a change that cannot be written.
   */
  async applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]> {
    const { vault } = await this.#load();
    const sidecarText = await readText(join(this.root, SIDECAR_FILE));
    if (sidecarText !== null) {
      const problems = new IssueList();
      parseSidecar(sidecarText, problems);
      const bad = problems.issues.find((i) => i.severity === "error" && i.rule === "sidecar");
      if (bad !== undefined) {
        throw new ChangeError(
          `${SIDECAR_FILE} cannot be changed while it is invalid: ${bad.message}`,
        );
      }
    }
    const sidecar: Sidecar = cloneSidecar(vault.sidecar);
    const files = new Map<string, { previous: string | null; next: string | null }>();
    for (const change of changes) {
      const path = `${change.concept}.md`;
      let known = files.get(path);
      if (known === undefined) {
        const previous = await readText(join(this.root, path));
        known = { previous, next: previous };
        files.set(path, known);
      }
      known.next = applyVaultChange(change, known.next, sidecar, vault.config, vault.scope);
    }
    const edits: FileEdit[] = [];
    for (const [path, { previous, next }] of files) {
      if (next !== null && next !== previous) edits.push({ path, previous, next });
    }
    // The sidecar is written again only when what it says changed, not when its layout differs.
    if (canonicalValue(sidecar) !== canonicalValue(vault.sidecar)) {
      edits.push({ path: SIDECAR_FILE, previous: sidecarText, next: renderSidecar(sidecar) });
    }
    return edits;
  }

  /** The current vault; concurrent callers share one read. */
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
    const [snapshot, git] = await Promise.all([readVault(this.root, this.#limits), commit]);
    const hash = snapshot.contentHash;
    const revision =
      git === undefined
        ? `sha256:${hash}`
        : git.tree !== undefined && matchesTree(snapshot, git.tree, git.head)
          ? git.head
          : `${git.head}+${hash}`;
    const previous = this.#loaded;
    if (previous?.revision === revision) return previous;
    const vault = previous?.vault.contentHash === hash ? previous.vault : buildVault(snapshot);
    this.#loaded = { revision, vault };
    return this.#loaded;
  }
}

/** Whether the snapshot holds exactly the commit's vault files, byte for byte. */
function matchesTree(snapshot: VaultSnapshot, tree: Map<string, string>, commit: string): boolean {
  const read = [...snapshot.files];
  if (snapshot.sidecar !== undefined) read.push({ file: SIDECAR_FILE, bytes: snapshot.sidecar });
  let expected = 0;
  for (const path of tree.keys())
    if (isVaultPath(path, snapshot.scope, snapshot.exclude)) expected++;
  if (expected !== read.length) return false;
  return read.every(({ file, bytes }) => tree.get(file) === blobId(bytes, commit));
}
