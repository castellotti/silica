// Managed clones of stores configured by `remote`: cloned into the state directory on start and
// refreshed with `git fetch` on the store's interval. Silica owns these clones, so a refresh moves
// the work tree to the fetched commit. A store configured by `path` is never modified.

import { execFile } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";

const GIT_TIMEOUT_MS = 120_000;

/**
 * git without inherited `GIT_*` variables, prompts, hooks, fsmonitor or automatic maintenance
 * (`git fetch` would otherwise start a detached `git maintenance` that outlives the call).
 */
function git(cwd: string, args: string[]): Promise<void> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("GIT_")) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  const config = [
    "core.fsmonitor=false",
    `core.hooksPath=${devNull}`,
    "gc.auto=0",
    "maintenance.auto=false",
  ];
  return new Promise((done, fail) => {
    execFile(
      "git",
      [...config.flatMap((c) => ["-c", c]), ...args],
      { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error)
          fail(new Error(`git ${args[0]} failed: ${String(stderr).trim() || error.message}`));
        else done();
      },
    );
  });
}

/** The directory of a store's managed clone. */
export function clonePath(stateDir: string, storeId: string): string {
  return join(stateDir, "stores", storeId);
}

/** Clones the store if its managed clone does not exist yet. */
export async function ensureClone(
  dir: string,
  remote: string,
  branch: string | undefined,
): Promise<void> {
  try {
    await access(join(dir, ".git"));
    return;
  } catch {
    // not cloned yet
  }
  const parent = join(dir, "..");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await git(parent, [
    "clone",
    "--quiet",
    "--single-branch",
    ...(branch !== undefined ? ["--branch", branch] : []),
    "--",
    remote,
    dir,
  ]);
}

/** Fetches the store's branch (or the remote HEAD) and moves the clone to it. */
export async function refreshClone(dir: string, branch: string | undefined): Promise<void> {
  await git(dir, ["fetch", "--quiet", "--no-tags", "origin", branch ?? "HEAD"]);
  await git(dir, ["reset", "--quiet", "--hard", "FETCH_HEAD"]);
}
