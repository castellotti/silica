// `silica verify-pr` (C.9.1): the independent check of a store change. It reads the store at the
// base and head revisions from git, finds the changed facts, derives each again from its source
// with no cache, and checks the diff and the commit messages for privacy. It runs with no model and
// merges nothing.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Clock, checkTextPrivacy, type Fact, type StoreConfig } from "@silica/core";
import { deploymentFromEnv, Engine, type FetcherSettings } from "@silica/runtime";
import { OkfStore, parseYaml } from "@silica/store-okf";
import { runGit } from "@silica/writers";
import { diffStores, type Side } from "./diff.ts";
import { buildReport, classify, type FactCheck, type PrReport } from "./report.ts";

export interface VerifyPrOptions {
  /** A directory inside the store's git repository. */
  repo: string;
  base: string;
  head: string;
  /** Id used in the report. Default `main`. */
  store?: string;
  /** Where the bundle sits in the repository (`""` for the root). */
  prefix?: string;
  /**
   * The store's own repository, as `host/owner/name` URLs it may be written as (e.g. its
   * `remote`). A `git` source that points into it is read from the head revision.
   */
  ownRepo?: (repo: string) => boolean;
  /** `attribution` of the store, for the privacy rules. Default: the store's own config. */
  clock?: Clock;
  fetchers?: FetcherSettings;
  deadlineMs?: number;
}

const GIT_TIMEOUT = 60_000;

async function git(repo: string, ...args: string[]): Promise<string> {
  const r = await runGit(args, { cwd: repo, timeoutMs: GIT_TIMEOUT });
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.error}`);
  return r.stdout;
}

/** The text of a file at a revision, or null when it is not there. */
async function show(repo: string, rev: string, path: string): Promise<string | null> {
  const r = await runGit(["show", `${rev}:${path}`], {
    cwd: repo,
    timeoutMs: GIT_TIMEOUT,
    raw: true,
  });
  return r.ok ? r.stdout : null;
}

async function checkout(repo: string, rev: string, dir: string): Promise<void> {
  await git(repo, "worktree", "add", "--quiet", "--detach", dir, rev);
}

async function snapshot(root: string, id: string) {
  return new OkfStore({ id, root }).snapshot();
}

export async function verifyPr(options: VerifyPrOptions): Promise<PrReport> {
  const prefix = options.prefix ?? "";
  const storeId = options.store ?? "main";
  const [givenBase, head] = await Promise.all([
    git(options.repo, "rev-parse", "--verify", `${options.base}^{commit}`),
    git(options.repo, "rev-parse", "--verify", `${options.head}^{commit}`),
  ]);
  // Compare against where the change branched, so later commits on the base are not read as
  // reverted by the change.
  const mb = await runGit(["merge-base", givenBase, head], {
    cwd: options.repo,
    timeoutMs: GIT_TIMEOUT,
  });
  const base = mb.ok && mb.stdout !== "" ? mb.stdout : givenBase;
  const work = await mkdtemp(join(tmpdir(), "silica-verify-pr-"));
  const baseDir = join(work, "base");
  const headDir = join(work, "head");
  try {
    await Promise.all([
      checkout(options.repo, base, baseDir),
      checkout(options.repo, head, headDir),
    ]);
    const baseRoot = join(baseDir, prefix);
    const headRoot = join(headDir, prefix);

    // The files that changed, inside the bundle.
    const names = await git(options.repo, "diff", "--name-only", "--no-renames", "-z", base, head);
    const changedPaths = names
      .split("\0")
      .filter((p) => p !== "" && (prefix === "" || p.startsWith(`${prefix}/`)))
      .map((p) => (prefix === "" ? p : p.slice(prefix.length + 1)));
    const read = async (rev: string, root: string) => {
      const files = new Map<string, string | null>();
      for (const path of changedPaths) {
        files.set(path, await show(options.repo, rev, prefix === "" ? path : `${prefix}/${path}`));
      }
      void root;
      return files;
    };
    const [baseSnap, headSnap, baseFiles, headFiles] = await Promise.all([
      snapshot(baseRoot, storeId),
      snapshot(headRoot, storeId),
      read(base, baseRoot),
      read(head, headRoot),
    ]);
    const baseSide: Side = {
      facts: baseSnap.listFacts(),
      files: baseFiles,
      config: baseSnap.config,
    };
    const headSide: Side = {
      facts: headSnap.listFacts(),
      files: headFiles,
      // The base's settings govern the check: a change cannot loosen the rules it is judged by.
      config: baseSnap.config,
    };
    const diff = diffStores(baseSide, headSide);

    // Derive each changed fact again from its source, read as the head revision has it.
    const facts: FactCheck[] = [];
    const checkable = diff.changed.filter(
      (c) => c.fact.state === "present" && c.fact.mode !== undefined,
    );
    for (const c of diff.changed) {
      if (checkable.includes(c)) continue;
      const why = classify(
        c.fact,
        { level: "unverified", verified: false, detail: "", checkedAt: "", cached: false },
        baseSnap.config,
      );
      facts.push({ key: c.fact.key, ...why });
    }
    if (checkable.length > 0) {
      const own = options.ownRepo;
      const ownPaths = new Set<string>();
      const rewrite = (fact: Fact): Fact => {
        const src = fact.source;
        if (own && prefix === "" && src?.kind === "git" && src.ref === undefined && own(src.repo)) {
          ownPaths.add(src.path);
          return { ...fact, source: { kind: "file", path: src.path } };
        }
        return fact;
      };
      // Whether any fact needs the head's own files decides whether the throwaway checkout gets a
      // file rule; decide it before the engine reads the store's settings.
      if (own && prefix === "") {
        for (const c of checkable) rewrite(c.fact);
      }
      // The throwaway checkout runs on the base's settings, never the head's.
      await useBaseConfig(options.repo, base, prefix, headRoot);
      if (ownPaths.size > 0) await allowOwnFiles(headRoot, [...ownPaths]);
      const loaded = deploymentFromEnv({
        SILICA_STORE_PATH: headRoot,
        SILICA_STATE_DIR: join(work, "state"),
      });
      if (loaded === undefined) throw new Error("could not set up the head revision for checking");
      const engine = await Engine.start({
        ...loaded,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.fetchers ? { fetchers: options.fetchers } : {}),
      });
      try {
        const report = await engine.verify({
          facts: checkable.map((c) => c.fact.key),
          store: "main",
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          rewrite,
        });
        for (const checked of report.facts) {
          const c = checkable.find((x) => x.fact.key === checked.key);
          if (!c) continue;
          facts.push({ key: checked.key, ...classify(c.fact, checked.verdict, baseSnap.config) });
        }
        for (const key of report.unknown) {
          facts.push({
            key,
            result: "fail",
            detail: "the fact could not be found at the head revision",
          });
        }
      } finally {
        engine.close();
      }
    }

    const privacy = await privacyFindings(options.repo, base, head, baseSnap.config);
    return buildReport({
      store: storeId,
      base,
      head,
      facts: facts.sort((a, b) => a.key.localeCompare(b.key)),
      outside: diff.outside,
      privacy,
    });
  } finally {
    await runGit(["worktree", "remove", "--force", baseDir], {
      cwd: options.repo,
      timeoutMs: GIT_TIMEOUT,
    });
    await runGit(["worktree", "remove", "--force", headDir], {
      cwd: options.repo,
      timeoutMs: GIT_TIMEOUT,
    });
    await runGit(["worktree", "prune"], { cwd: options.repo, timeoutMs: GIT_TIMEOUT });
    await rm(work, { recursive: true, force: true });
  }
}

/** The commit messages of the change and its added lines, against the store's privacy rules. */
async function privacyFindings(
  repo: string,
  base: string,
  head: string,
  config: StoreConfig,
): Promise<PrReport["privacy"]> {
  const opts = { attribution: config.write.attribution };
  const out: PrReport["privacy"] = [];
  const log = await git(repo, "log", "--format=%H%x00%B%x00%x00", `${base}..${head}`);
  for (const entry of log.split("\0\0")) {
    const [sha, message] = entry.trim().split("\0");
    if (!sha || message === undefined) continue;
    for (const v of checkTextPrivacy(message, "commit-message", opts)) {
      out.push({ where: `commit ${sha.slice(0, 8)}, ${v.where}`, message: v.message });
    }
  }
  const added = await git(repo, "diff", "--no-renames", "-U0", base, head);
  const seen = new Set<string>();
  for (const l of added.split("\n")) {
    if (!l.startsWith("+") || l.startsWith("+++")) continue;
    for (const v of checkTextPrivacy(l.slice(1), "commit-message", opts)) {
      const key = `${v.where}\0${v.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ where: `added text, ${v.where}`, message: v.message });
    }
  }
  return out;
}

/** Puts the base revision's settings file in the head checkout (or removes the head's). */
async function useBaseConfig(
  repo: string,
  base: string,
  prefix: string,
  root: string,
): Promise<void> {
  const rel = prefix === "" ? ".silica/config.yaml" : `${prefix}/.silica/config.yaml`;
  const text = await show(repo, base, rel);
  const path = join(root, ".silica", "config.yaml");
  if (text === null) await rm(path, { force: true });
  else {
    await mkdir(join(root, ".silica"), { recursive: true });
    await writeFile(path, text);
  }
}

/** Lets the throwaway head checkout read files of its own repository. */
async function allowOwnFiles(root: string, paths: string[]): Promise<void> {
  const path = join(root, ".silica", "config.yaml");
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch {
    // A store with no settings file has nothing to extend.
  }
  const parsed = parseYaml(text);
  const config =
    parsed.ok && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as Record<string, unknown>)
      : {};
  const sources = (
    typeof config.sources === "object" && config.sources !== null ? config.sources : {}
  ) as Record<string, unknown>;
  const allow = Array.isArray(sources.allow) ? sources.allow : [];
  config.sources = {
    ...sources,
    allow: [...allow, ...paths.map((path) => ({ kind: "file", path }))],
  };
  await mkdir(join(root, ".silica"), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}
