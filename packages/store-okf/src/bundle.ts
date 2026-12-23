// Reading a whole OKF bundle from disk in two steps: a snapshot of the raw bytes (walk and
// read), then the parsed bundle (frontmatter, facts, index). Splitting them lets the store skip
// parsing when the bytes have not changed, and compare the bytes with a git commit.

import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  conceptIdProblem,
  type Fact,
  type FactKey,
  isPlainObject,
  type StoreConfig,
  type StoreListing,
  validateStoreConfig,
} from "@castellotti/core";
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

/** Files opened at once while reading a snapshot. */
const READ_BATCH = 32;

export interface SnapshotFile {
  /** Bundle-relative path, `/`-separated. */
  file: string;
  bytes: Uint8Array;
}

/** The raw bytes of a bundle: what was read, and what could not be. */
export interface Snapshot {
  /** Every file read: the store config first (when there is one), then markdown in path order. */
  files: SnapshotFile[];
  /** Problems met while walking and reading. */
  issues: StoreIssue[];
  /** SHA-256 over the paths and contents of every file read. */
  contentHash: string;
  /** The store config's `exclude`: paths the walk skipped (see {@link isExcluded}). */
  exclude: string[];
}

export interface Bundle {
  config: StoreConfig;
  /** Concepts by id, in id order. */
  concepts: Map<string, Concept>;
  /** Facts by key, in key order. */
  facts: Map<FactKey, Fact>;
  /** The stores a directory lists, in concept order; empty unless `config.role` is `directory`. */
  listings: DirectoryListing[];
  index: SearchIndex;
  issues: StoreIssue[];
  /** {@link Snapshot.contentHash} of the snapshot the bundle was built from. */
  contentHash: string;
}

/** Whether `path` is one of the store config's `exclude` entries or lies under one (whole segments). */
export function isExcluded(path: string, exclude: readonly string[]): boolean {
  return exclude.some((e) => path === e || path.startsWith(`${e}/`));
}

/**
 * Whether the walk reads a bundle-relative path: `.md` files outside dot-directories and outside
 * `exclude`, and the store config. Used to compare a snapshot with a git tree.
 */
export function isBundlePath(path: string, exclude: readonly string[] = []): boolean {
  if (path === STORE_CONFIG_FILE) return true;
  return (
    path.endsWith(".md") &&
    !path.split("/").some((s) => s.startsWith(".")) &&
    !isExcluded(path, exclude)
  );
}

/**
 * Why a concept may not be written at this id even though the id is valid: a reserved file name,
 * or a place the walk never reads (a dot-directory, or `exclude`). Undefined when it may.
 */
export function conceptPlaceProblem(
  concept: string,
  exclude: readonly string[] = [],
): string | undefined {
  if (RESERVED_FILES.has(`${concept.split("/").at(-1)}.md`)) {
    return "is a reserved file name (index, log)";
  }
  if (!isBundlePath(`${concept}.md`, exclude)) {
    return "would not be part of the store (a hidden directory, or excluded)";
  }
  return undefined;
}

/** Reads a bundle: {@link readSnapshot}, then {@link buildBundle}. */
export async function loadBundle(
  root: string,
  limits: BundleLimits = DEFAULT_LIMITS,
): Promise<Bundle> {
  return buildBundle(await readSnapshot(root, limits));
}

/**
 * Reads the raw bytes of a bundle. Walks every directory except dot-directories, reads `.md`
 * files and the store config, and never follows symbolic links (so nothing outside the bundle is
 * read). Everything wrong is reported in `issues`; nothing stops the rest being read.
 */
export async function readSnapshot(
  root: string,
  limits: BundleLimits = DEFAULT_LIMITS,
  /** Paths to skip in addition to the store config's `exclude`. */
  skip: readonly string[] = [],
): Promise<Snapshot> {
  const issues = new IssueList();
  const files: SnapshotFile[] = [];
  let exclude: string[] = [...skip];

  // O_NOFOLLOW guards only the file itself; a linked `.silica` directory is refused here.
  const dir = await lstat(join(root, ".silica")).catch(() => undefined);
  if (dir?.isDirectory()) {
    const bytes = await readBytes(root, STORE_CONFIG_FILE, limits, issues, true);
    if (bytes !== undefined) {
      const config: SnapshotFile = { file: STORE_CONFIG_FILE, bytes };
      files.push(config);
      // Read here only for `exclude`, so the walk can skip those paths; buildBundle reports
      // whatever is wrong with the config.
      exclude = [...skip, ...excludeOf(decode(config, new IssueList()))];
    }
  } else if (dir !== undefined) {
    issues.error(
      "store-config",
      ".silica",
      "must be a directory, not a link or file; defaults apply",
    );
  }
  // Read in batches; each read reports into its own list so files and issues keep path order.
  const paths = await walk(root, limits, issues, exclude);
  for (let i = 0; i < paths.length; i += READ_BATCH) {
    const batch = await Promise.all(
      paths.slice(i, i + READ_BATCH).map(async (file) => {
        const own = new IssueList();
        return { file, bytes: await readBytes(root, file, limits, own, false), own };
      }),
    );
    for (const { file, bytes, own } of batch) {
      issues.issues.push(...own.issues);
      if (bytes !== undefined) files.push({ file, bytes });
    }
  }

  const hash = createHash("sha256");
  for (const { file, bytes } of files) {
    hash.update(`${file}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return { files, issues: issues.issues, contentHash: hash.digest("hex"), exclude };
}

/**
 * Parses a snapshot. `index.md` and `log.md` are checked, never served. Concepts and facts come
 * out in id and key order.
 */
export function buildBundle(snapshot: Snapshot): Bundle {
  const issues = new IssueList();
  issues.issues.push(...snapshot.issues);
  const configFile = snapshot.files.find((f) => f.file === STORE_CONFIG_FILE);
  const config = readConfig(configFile && decode(configFile, issues), issues);

  const concepts: Concept[] = [];
  for (const entry of snapshot.files) {
    if (entry === configFile) continue;
    const { file } = entry;
    const text = decode(entry, issues);
    if (text === undefined) continue;
    if (RESERVED_FILES.has(file.split("/").at(-1) as string)) {
      checkReserved(file, text, issues);
      continue;
    }
    const id = file.slice(0, -".md".length);
    const problem = conceptIdProblem(id);
    if (problem !== undefined) {
      issues.error("concept-id", file, `cannot be a concept: its id ${problem}`);
      continue;
    }
    concepts.push(parseConcept(id, file, text, config, issues));
  }
  concepts.sort((a, b) => compare(a.id, b.id));

  const listings = collectListings(concepts, issues);
  const facts = concepts.flatMap((c) => c.facts).sort((a, b) => compare(a.key, b.key));
  return {
    config,
    concepts: new Map(concepts.map((c) => [c.id, c])),
    facts: new Map(facts.map((f) => [f.key, f])),
    listings,
    index: new SearchIndex(concepts),
    issues: issues.issues,
    contentHash: snapshot.contentHash,
  };
}

/** A directory entry: the store a concept lists, with the concept's own words for search. */
export interface DirectoryListing extends StoreListing {
  /** The concept (bundle-relative id) that lists the store. */
  concept: string;
  title: string;
  description?: string;
  tags: string[];
}

/** Store ids are unique within a directory; a later entry with the same id is an error and skipped. */
function collectListings(concepts: readonly Concept[], issues: IssueList): DirectoryListing[] {
  const out: DirectoryListing[] = [];
  const firstFile = new Map<string, string>();
  for (const c of concepts) {
    if (c.listing === undefined) continue;
    const earlier = firstFile.get(c.listing.id);
    if (earlier !== undefined) {
      issues.error(
        "directory-entry",
        c.file,
        `store id '${c.listing.id}' is already listed by ${earlier}`,
        "x-silica.store.id",
      );
      continue;
    }
    firstFile.set(c.listing.id, c.file);
    const entry: DirectoryListing = {
      ...c.listing,
      concept: c.id,
      title: c.title,
      tags: c.tags,
    };
    if (c.description !== undefined) entry.description = c.description;
    out.push(entry);
  }
  return out;
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function defaultConfig(): StoreConfig {
  const defaults = validateStoreConfig(null);
  if (!defaults.ok) throw new Error("default store config is invalid");
  return defaults.value;
}

/**
 * The `exclude` of a store config, read on its own: one error elsewhere in the config must not
 * make Silica read what the store asked it to skip. An invalid `exclude` is ignored (and reported
 * by `buildBundle`, with the rest of the config's errors).
 */
function excludeOf(text: string | undefined): string[] {
  if (text === undefined) return [];
  const parsed = parseYaml(text);
  if (!parsed.ok || !isPlainObject(parsed.value) || !("exclude" in parsed.value)) return [];
  const result = validateStoreConfig({ exclude: parsed.value.exclude });
  return result.ok ? result.value.exclude : [];
}

/** The validated store config; the defaults when it is missing or invalid. */
export function readConfig(text: string | undefined, issues: IssueList): StoreConfig {
  if (text === undefined) return defaultConfig();
  const parsed = parseYaml(text);
  if (!parsed.ok) {
    issues.error(
      "store-config",
      STORE_CONFIG_FILE,
      `not valid YAML: ${parsed.message}; defaults apply`,
    );
    return defaultConfig();
  }
  const result = validateStoreConfig(parsed.value);
  for (const w of result.warnings) {
    issues.warn("store-config", STORE_CONFIG_FILE, w.message, w.path);
  }
  if (!result.ok) {
    for (const e of result.errors) {
      issues.error("store-config", STORE_CONFIG_FILE, e.message, e.path);
    }
    return defaultConfig();
  }
  return result.value;
}

/** Bundle-relative paths of the markdown files, sorted. */
async function walk(
  root: string,
  limits: BundleLimits,
  issues: IssueList,
  exclude: readonly string[],
): Promise<string[]> {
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
      if (isExcluded(rel, exclude)) continue;
      const markdown = entry.name.endsWith(".md");
      if (entry.isSymbolicLink()) {
        if (markdown) issues.warn("file", rel, "symbolic links are not followed");
      } else if (entry.isDirectory()) {
        if (depth + 1 > limits.maxDepth) {
          issues.error("file", rel, `nested deeper than ${limits.maxDepth} directories; skipped`);
        } else {
          pending.push({ dir: rel, depth: depth + 1 });
        }
      } else if (markdown) {
        files.push(rel);
      } else if (entry.name.toLowerCase().endsWith(".md")) {
        issues.warn("file", rel, "OKF concepts end in lowercase '.md'; this file is not read");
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

/**
 * Reads a bundle file without following a symbolic link and without blocking on a FIFO or
 * device. Undefined (and an issue) when it cannot be read; with `optional`, a missing file is not
 * an issue.
 */
export async function readBytes(
  root: string,
  file: string,
  limits: BundleLimits,
  issues: IssueList,
  optional: boolean,
): Promise<Uint8Array | undefined> {
  // O_NOFOLLOW refuses a symbolic link in the last component; O_NONBLOCK keeps open() from
  // waiting for a writer on a FIFO (it has no effect on regular files). Both where supported.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  try {
    const handle = await open(join(root, file), flags);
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
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (e) {
    const code = errorCode(e);
    if (!(optional && code === "ENOENT")) issues.error("file", file, `cannot be read: ${code}`);
    return undefined;
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

export function decode(entry: SnapshotFile, issues: IssueList): string | undefined {
  try {
    return UTF8.decode(entry.bytes);
  } catch {
    issues.error("file", entry.file, "is not valid UTF-8");
    return undefined;
  }
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}
