// Reading a whole vault from disk: the raw bytes first (notes, store config, sidecar), then the
// parsed vault (facts and search index). The split lets the store skip parsing when the bytes have
// not changed, and compare the bytes with a git commit.

import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Fact, FactKey, StoreConfig } from "@silica/core";
import {
  type BundleLimits,
  type Concept,
  compare,
  DEFAULT_LIMITS,
  decode,
  IssueList,
  isBundlePath,
  readBytes,
  readConfig,
  readSnapshot,
  SearchIndex,
  type SnapshotFile,
  STORE_CONFIG_FILE,
  type StoreIssue,
} from "@silica/store-okf";
import { parseNote } from "./note.ts";
import { parseSidecar, SIDECAR_FILE, type Sidecar } from "./sidecar.ts";

/** claude-obsidian marks the root of its vaults with this file; its notes live under `wiki/`. */
const WORKSPACE_FILE = ".claude-obsidian.json";
const WIKI_DIR = "wiki";
/** Intake: files waiting to be filed, never knowledge. */
const INBOX_DIR = "inbox";

/** Which notes a vault serves: all of them, or (a claude-obsidian vault) those under `wiki/`. */
export type Scope = "vault" | "wiki";

/** Whether a vault-relative path is read, given the scope. */
export function inScope(path: string, scope: Scope): boolean {
  if (scope === "wiki") return path.startsWith(`${WIKI_DIR}/`);
  return !path.startsWith(`${INBOX_DIR}/`);
}

/** Whether the walk reads a vault-relative path (see `isBundlePath`), the sidecar included. */
export function isVaultPath(path: string, scope: Scope, exclude: readonly string[]): boolean {
  if (path === SIDECAR_FILE) return true;
  return isBundlePath(path, exclude) && (path === STORE_CONFIG_FILE || inScope(path, scope));
}

/** The raw bytes of a vault. */
export interface VaultSnapshot {
  scope: Scope;
  /** The store config first (when there is one), then the notes in path order. */
  files: SnapshotFile[];
  /** The sidecar's bytes, when there is one. */
  sidecar: Uint8Array | undefined;
  issues: StoreIssue[];
  /** SHA-256 over the paths and contents of everything read. */
  contentHash: string;
  exclude: string[];
}

export interface Vault {
  config: StoreConfig;
  sidecar: Sidecar;
  /** Concepts by id, in id order. */
  concepts: Map<string, Concept>;
  /** Facts by key, in key order. */
  facts: Map<FactKey, Fact>;
  index: SearchIndex;
  issues: StoreIssue[];
  contentHash: string;
  scope: Scope;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() ?? false;
}

/** Reads the bytes of a vault. Everything wrong is reported in `issues`; the rest is still read. */
export async function readVault(
  root: string,
  limits: BundleLimits = DEFAULT_LIMITS,
): Promise<VaultSnapshot> {
  const scoped =
    (await lstat(join(root, WORKSPACE_FILE)).catch(() => undefined))?.isFile() === true &&
    (await isDirectory(join(root, WIKI_DIR)));
  const scope: Scope = scoped ? "wiki" : "vault";
  // Out-of-scope paths are not walked, so they cannot hit the limits or report read errors.
  const skip =
    scope === "vault"
      ? [INBOX_DIR]
      : (await readdir(root).catch(() => [] as string[])).filter((n) => n !== WIKI_DIR);
  const base = await readSnapshot(root, limits, skip);
  const issues = new IssueList();
  issues.issues.push(...base.issues);
  const files = base.files.filter((f) => f.file === STORE_CONFIG_FILE || inScope(f.file, scope));

  // A linked `.silica` is refused by readSnapshot; the sidecar is not read through it either.
  const sidecar = (await isDirectory(join(root, ".silica")))
    ? await readBytes(root, SIDECAR_FILE, limits, issues, true)
    : undefined;

  const hash = createHash("sha256");
  hash.update(`${scope}\n`);
  for (const { file, bytes } of files) {
    hash.update(`${file}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  if (sidecar !== undefined) {
    hash.update(`${SIDECAR_FILE}\0${createHash("sha256").update(sidecar).digest("hex")}\n`);
  }
  return {
    scope,
    files,
    sidecar,
    issues: issues.issues,
    contentHash: hash.digest("hex"),
    exclude: base.exclude,
  };
}

/**
 * Parses a vault snapshot. Concepts and facts come out in id and key order. The notes the sidecar
 * names but the vault does not hold, and notes that share a name (so a wikilink to either is
 * ambiguous), are reported.
 */
export function buildVault(snapshot: VaultSnapshot): Vault {
  const issues = new IssueList();
  issues.issues.push(...snapshot.issues);
  const configFile = snapshot.files.find((f) => f.file === STORE_CONFIG_FILE);
  const config = readConfig(configFile && decode(configFile, issues), issues);
  if (config.role === "directory") {
    issues.warn(
      "store-config",
      STORE_CONFIG_FILE,
      "a vault cannot be a directory of stores; 'role: directory' is ignored",
      "role",
    );
  }
  const sidecar = parseSidecar(
    snapshot.sidecar === undefined
      ? undefined
      : decode({ file: SIDECAR_FILE, bytes: snapshot.sidecar }, issues),
    issues,
  );

  const concepts: Concept[] = [];
  const seen = new Set<string>();
  const byName = new Map<string, string>();
  for (const entry of snapshot.files) {
    if (entry === configFile) continue;
    const text = decode(entry, issues);
    if (text === undefined) continue;
    const id = entry.file.slice(0, -".md".length);
    seen.add(id);
    const concept = parseNote(id, entry.file, text, sidecar.notes[id], config, issues);
    if (concept === undefined) continue;
    const name = (id.split("/").at(-1) as string).toLowerCase();
    const earlier = byName.get(name);
    if (earlier !== undefined) {
      issues.warn(
        "vault-note",
        entry.file,
        `shares its name with ${earlier}, so a wikilink to either is ambiguous`,
      );
    } else {
      byName.set(name, entry.file);
    }
    concepts.push(concept);
  }
  for (const id of Object.keys(sidecar.notes)) {
    if (!seen.has(id) && inScopeId(id, snapshot.scope)) {
      issues.warn(
        "sidecar",
        SIDECAR_FILE,
        `names a note that is not in the vault: ${id}`,
        `notes.${id}`,
      );
    }
  }
  concepts.sort((a, b) => compare(a.id, b.id));
  const facts = concepts.flatMap((c) => c.facts).sort((a, b) => compare(a.key, b.key));
  return {
    config,
    sidecar,
    concepts: new Map(concepts.map((c) => [c.id, c])),
    facts: new Map(facts.map((f) => [f.key, f])),
    index: new SearchIndex(concepts),
    issues: issues.issues,
    contentHash: snapshot.contentHash,
    scope: snapshot.scope,
  };
}

function inScopeId(id: string, scope: Scope): boolean {
  return inScope(`${id}.md`, scope);
}
