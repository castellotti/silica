// The few git queries the read path needs, run without a shell. Only plumbing that reads the
// object store is used (`rev-parse`, `ls-tree`): no command here looks at the work tree, so none
// runs a filter, hook or fsmonitor configured by the repository being read.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

const GIT_TIMEOUT_MS = 10_000;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The environment for git: the caller's, without `GIT_*` variables. When Silica runs inside a
 * git hook, `GIT_DIR` and friends point at the hook's repository, not the store's.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("GIT_")) env[k] = v;
  }
  env.GIT_OPTIONAL_LOCKS = "0"; // read-only: never take the index lock
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      // fsmonitor is a command the repository's config can name; never let it run.
      ["-C", cwd, "-c", "core.fsmonitor=false", ...args],
      { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

/**
 * The commit `HEAD` points to, if `dir` is inside a git work tree with at least one commit and
 * git is installed; otherwise undefined.
 */
export async function gitHead(dir: string): Promise<string | undefined> {
  const out = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const sha = out?.trim();
  return sha !== undefined && COMMIT_ID.test(sha) ? sha : undefined;
}

/**
 * The regular files (not links or submodules) under `dir` in `commit`, as `dir`-relative path →
 * blob id. Undefined when git cannot tell.
 */
export async function gitTree(
  dir: string,
  commit: string,
): Promise<Map<string, string> | undefined> {
  const out = await git(dir, ["ls-tree", "-r", "-z", commit]);
  if (out === undefined) return undefined;
  const blobs = new Map<string, string>();
  for (const record of out.split("\0")) {
    // `<mode> SP <type> SP <object> TAB <path>`
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, id] = record.slice(0, tab).split(" ");
    if (type === "blob" && (mode === "100644" || mode === "100755") && id !== undefined) {
      blobs.set(record.slice(tab + 1), id);
    }
  }
  return blobs;
}

/** The git blob id of some content, for a repository whose commit ids look like `commit`. */
export function blobId(bytes: Uint8Array, commit: string): string {
  return createHash(commit.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}
