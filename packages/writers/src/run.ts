// Runs `git` and `gh` without a shell: no inherited repository-location `GIT_*` variables, no prompts, no hooks, no
// fsmonitor, no automatic maintenance. The user's own configuration (identity, credentials, signing)
// still applies, since these writers act with the user's credentials.

import { execFile } from "node:child_process";
import { devNull } from "node:os";

export interface Ran {
  ok: boolean;
  stdout: string;
  /** First line of stderr, or the error message. */
  error: string;
}

export interface RunOptions {
  cwd: string;
  /** Milliseconds before the process is killed. */
  timeoutMs: number;
  /** Return stdout exactly as written, not trimmed (file contents). */
  raw?: boolean;
}

const GIT_CONFIG = [
  "core.fsmonitor=false",
  `core.hooksPath=${devNull}`,
  "gc.auto=0",
  "maintenance.auto=false",
];

/** Variables that would point git at another repository; credentials and config pass through. */
const REPO_LOCATION = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
]);

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!REPO_LOCATION.has(k.toUpperCase())) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GH_PROMPT_DISABLED = "1";
  return env;
}

function run(command: string, args: string[], options: RunOptions): Promise<Ran> {
  return new Promise((done) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: environment(),
        timeout: Math.max(1, options.timeoutMs),
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          done({
            ok: true,
            stdout: options.raw ? String(stdout) : String(stdout).trim(),
            error: "",
          });
          return;
        }
        const line = String(stderr).trim().split("\n")[0] ?? "";
        done({ ok: false, stdout: String(stdout).trim(), error: line || error.message });
      },
    );
  });
}

export function git(args: string[], options: RunOptions): Promise<Ran> {
  return run("git", [...GIT_CONFIG.flatMap((c) => ["-c", c]), ...args], options);
}

export function gh(path: string, args: string[], options: RunOptions): Promise<Ran> {
  return run(path, args, options);
}
