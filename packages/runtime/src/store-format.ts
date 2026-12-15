// Picking the adapter for a store directory: an OKF bundle or an Obsidian vault.

import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ChangeSet,
  Fact,
  FactHit,
  FactKey,
  FileEdit,
  SearchFilter,
  StoreConfig,
} from "@castellotti/core";
import { isPlainObject } from "@castellotti/core";
import { VaultStore } from "@castellotti/store-obsidian";
import {
  type BundleStore,
  type OkfSnapshot,
  OkfStore,
  parseYaml,
  STORE_CONFIG_FILE,
  type StoreCheck,
} from "@castellotti/store-okf";

const DETECT_TTL_MS = 1000;

export type StoreFormat = "okf" | "obsidian";

/** Files a vault has and a bundle does not (Obsidian's own folder; claude-obsidian's marker). */
const VAULT_MARKERS = [".obsidian", ".claude-obsidian.json"];

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined)) !== undefined;
}

/**
 * The format of the store at `root`: the `format` the store's own config names (`okf` or
 * `obsidian`) when it names one, else `obsidian` when the directory is an Obsidian vault
 * (it holds `.obsidian/` or `.claude-obsidian.json`), else `okf`.
 */
export async function detectFormat(root: string): Promise<StoreFormat> {
  const text = await readFile(join(root, STORE_CONFIG_FILE), "utf8").catch(() => undefined);
  if (text !== undefined) {
    const parsed = parseYaml(text);
    if (parsed.ok && isPlainObject(parsed.value)) {
      const named = parsed.value.format;
      if (named === "okf" || named === "obsidian") return named;
    }
  }
  for (const marker of VAULT_MARKERS) {
    if (await exists(join(root, marker))) return "obsidian";
  }
  return "okf";
}

/**
 * A store whose format is found when it is read, so that a directory can change from one format
 * to the other (or be added before it exists) without the engine being rebuilt.
 */
export class FormatStore implements BundleStore {
  readonly id: string;
  readonly root: string;
  readonly #okf: OkfStore;
  readonly #vault: VaultStore;
  #detected: Promise<StoreFormat> | undefined;
  #detectedAt = 0;

  constructor(options: { id: string; root: string }) {
    this.id = options.id;
    this.root = options.root;
    this.#okf = new OkfStore(options);
    this.#vault = new VaultStore(options);
  }

  /** The store's format as it is now. */
  #detect(): Promise<StoreFormat> {
    // Looked up once a second at most: a verify of many facts makes many calls.
    const now = Date.now();
    if (this.#detected === undefined || now - this.#detectedAt > DETECT_TTL_MS) {
      this.#detected = detectFormat(this.root);
      this.#detectedAt = now;
    }
    return this.#detected;
  }

  /** The adapter for the store's format as it is now. */
  async #current(): Promise<BundleStore> {
    return (await this.#detect()) === "obsidian" ? this.#vault : this.#okf;
  }

  format(): Promise<StoreFormat> {
    return this.#detect();
  }

  async search(query: string, limit: number, filter?: SearchFilter): Promise<FactHit[]> {
    return (await this.#current()).search(query, limit, filter);
  }

  async getFact(key: FactKey): Promise<Fact | undefined> {
    return (await this.#current()).getFact(key);
  }

  async *listFacts(filter?: { concept?: string }): AsyncIterable<Fact> {
    yield* (await this.#current()).listFacts(filter);
  }

  async revision(): Promise<string> {
    return (await this.#current()).revision();
  }

  async config(): Promise<StoreConfig> {
    return (await this.#current()).config();
  }

  async snapshot(): Promise<OkfSnapshot> {
    return (await this.#current()).snapshot();
  }

  async check(): Promise<StoreCheck> {
    return (await this.#current()).check();
  }

  async applyChange(change: ChangeSet): Promise<FileEdit[]> {
    return (await this.#current()).applyChange(change);
  }

  async applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]> {
    return (await this.#current()).applyChanges(changes);
  }
}
