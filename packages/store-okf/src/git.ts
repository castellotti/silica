// The few git queries the read path needs, run without a shell.

import { execFile } from "node:child_process";

const GIT_TIMEOUT_MS = 10_000;
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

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
      ["-C", cwd, ...args],
      { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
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
 * Whether anything under `dir` differs from `HEAD`: modified, staged, deleted or untracked files
 * (ignored files do not count). Undefined when git cannot tell.
 */
export async function gitDirty(dir: string): Promise<boolean | undefined> {
  const out = await git(dir, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
  ]);
  return out === undefined ? undefined : out.length > 0;
}
