// Reading a whole OKF bundle from disk: walk, read, parse, index.

import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  conceptIdProblem,
  type Fact,
  type FactKey,
  type StoreConfig,
  validateStoreConfig,
} from "@silica/core";
import { type Concept, parseConcept } from "./concept.ts";
import { IssueList, type StoreIssue } from "./issues.ts";
import { checkReserved, RESERVED_FILES } from "./reserved.ts";
import { SearchIndex } from "./search.ts";
import { parseYaml } from "./yaml.ts";

/** Bundle-relative path of the store config. */
export const STORE_CONFIG_FILE = ".silica/config.yaml";

export interface BundleLimits {
  /** Most markdown files read; beyond it the bundle is reported and the rest are skipped. */
  maxFiles: number;
  /** Largest file read, in bytes. */
  maxFileBytes: number;
  /** Deepest directory nesting walked. */
  maxDepth: number;
}

export const DEFAULT_LIMITS: BundleLimits = {
  maxFiles: 20_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxDepth: 32,
};

export interface Bundle {
  config: StoreConfig;
  /** Concepts by id, in id order. */
  concepts: Map<string, Concept>;
  /** Facts by key, in key order. */
  facts: Map<FactKey, Fact>;
  index: SearchIndex;
  issues: StoreIssue[];
  /** SHA-256 over the paths and contents of every file read (markdown and the store config). */
  contentHash: string;
}

/**
 * Reads a bundle. Walks every directory except dot-directories, reads `.md` files, and skips
 * symbolic links (so nothing outside the bundle is read). `index.md` and `log.md` are checked,
 * never served. Everything wrong is reported in `issues`; nothing stops the rest being read.
 */
export async function loadBundle(
  root: string,
  limits: BundleLimits = DEFAULT_LIMITS,
): Promise<Bundle> {
  const issues = new IssueList();
  const hash = createHash("sha256");
  const record = (file: string, bytes: Uint8Array) => {
    hash.update(`${file}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  };

  const config = await loadConfig(root, limits, issues, record);
  const files = await walk(root, limits, issues);
  const concepts = new Map<string, Concept>();

  for (const file of files) {
    const text = await readText(root, file, limits, issues, record);
    if (text === undefined) continue;
    const name = file.split("/").at(-1) as string;
    if (RESERVED_FILES.has(name)) {
      checkReserved(file, text, issues);
      continue;
    }
    const id = file.slice(0, -".md".length);
    const problem = conceptIdProblem(id);
    if (problem !== undefined) {
      issues.error("concept-id", file, `cannot be a concept: its id ${problem}`);
      continue;
    }
    concepts.set(id, parseConcept(id, file, text, config, issues));
  }

  const facts = new Map<FactKey, Fact>();
  for (const concept of concepts.values()) {
    for (const fact of concept.facts) facts.set(fact.key, fact);
  }
  return {
    config,
    concepts,
    facts: new Map([...facts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    index: new SearchIndex(concepts.values()),
    issues: issues.issues,
    contentHash: hash.digest("hex"),
  };
}

async function loadConfig(
  root: string,
  limits: BundleLimits,
  issues: IssueList,
  record: (file: string, bytes: Uint8Array) => void,
): Promise<StoreConfig> {
  const fallback = () => {
    const defaults = validateStoreConfig(null);
    if (!defaults.ok) throw new Error("default store config is invalid");
    return defaults.value;
  };
  // O_NOFOLLOW guards only the file itself; a linked `.silica` directory is refused here.
  const dir = await lstat(join(root, ".silica")).catch(() => undefined);
  if (dir === undefined) return fallback();
  if (!dir.isDirectory()) {
    issues.error(
      "store-config",
      ".silica",
      "must be a directory, not a link or file; defaults apply",
    );
    return fallback();
  }
  const text = await readText(root, STORE_CONFIG_FILE, limits, issues, record, true);
  if (text === undefined) return fallback();
  const parsed = parseYaml(text);
  if (!parsed.ok) {
    issues.error(
      "store-config",
      STORE_CONFIG_FILE,
      `not valid YAML: ${parsed.message}; defaults apply`,
    );
    return fallback();
  }
  const result = validateStoreConfig(parsed.value);
  for (const w of result.warnings)
    issues.warn("store-config", STORE_CONFIG_FILE, w.message, w.path);
  if (!result.ok) {
    for (const e of result.errors)
      issues.error("store-config", STORE_CONFIG_FILE, e.message, e.path);
    return fallback();
  }
  return result.value;
}

/** Bundle-relative paths of the markdown files, sorted. */
async function walk(root: string, limits: BundleLimits, issues: IssueList): Promise<string[]> {
  const files: string[] = [];
  const pending: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  while (pending.length > 0) {
    const { dir, depth } = pending.pop() as { dir: string; depth: number };
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch (e) {
      issues.error("file", dir, `cannot read the directory: ${errorCode(e)}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        if (entry.name.endsWith(".md")) issues.warn("file", rel, "symbolic links are not followed");
      } else if (entry.isDirectory()) {
        if (depth + 1 > limits.maxDepth) {
          issues.error("file", rel, `nested deeper than ${limits.maxDepth} directories; skipped`);
        } else {
          pending.push({ dir: rel, depth: depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(rel);
      }
    }
  }
  files.sort();
  if (files.length > limits.maxFiles) {
    issues.error(
      "file",
      "",
      `the bundle has ${files.length} markdown files; only the first ${limits.maxFiles} are read`,
    );
    files.length = limits.maxFiles;
  }
  return files;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Reads a bundle file as UTF-8 text without following symbolic links. Undefined (and an issue)
 * when it cannot be read; with `optional`, a missing file is not an issue.
 */
async function readText(
  root: string,
  file: string,
  limits: BundleLimits,
  issues: IssueList,
  record: (file: string, bytes: Uint8Array) => void,
  optional = false,
): Promise<string | undefined> {
  let bytes: Uint8Array;
  try {
    // O_NOFOLLOW refuses a symbolic link in the last component (where supported).
    const handle = await open(join(root, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        issues.error("file", file, "is not a regular file");
        return undefined;
      }
      if (stat.size > limits.maxFileBytes) {
        issues.error("file", file, `is larger than ${limits.maxFileBytes} bytes; skipped`);
        return undefined;
      }
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (e) {
    const code = errorCode(e);
    if (!(optional && code === "ENOENT")) issues.error("file", file, `cannot be read: ${code}`);
    return undefined;
  }
  record(file, bytes);
  try {
    return UTF8.decode(bytes);
  } catch {
    issues.error("file", file, "is not valid UTF-8");
    return undefined;
  }
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}
