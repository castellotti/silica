// The `local-git` writer: the change as a branch of the store's own repository, made in a separate
// git worktree under the state directory (the store's checkout is never touched), committed and
// pushed with the user's own git credentials, and opened as a pull request with `gh` when it is
// installed and signed in. Without `gh` the pushed branch is returned.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Deadline, WriteOutcome, WriteRequest, Writer } from "@castellotti/core";
import { onBase } from "./base.ts";
import { gh, git, type Ran, type RunOptions } from "./run.ts";

export interface LocalGitOptions {
  /** A directory inside the store's repository (the store's root). */
  repo: string;
  /** Where worktrees are made; one directory per branch, removed after the write. */
  worktrees: string;
  remote?: string;
  /** The branch the pull request targets. Default: the remote's default branch, else `main`. */
  base?: string;
  /** The `gh` command. `null`: never open a pull request. */
  gh?: string | null;
  /** Epoch milliseconds, on the clock the deadline is measured on. Default: the system clock. */
  now?: () => number;
}

/** Branches Silica may reset and force-push: only its own. */
const OWN_BRANCH = /^silica\/[a-z0-9-]+$/;

const FAILED = (detail: string): WriteOutcome => ({ status: "failed", detail });

export function localGitWriter(options: LocalGitOptions): Writer {
  return {
    kind: "local-git",
    propose: (req, deadline) => propose(options, req, deadline).catch((e) => FAILED(messageOf(e))),
  };
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "unknown error";
}

async function propose(
  options: LocalGitOptions,
  req: WriteRequest,
  deadline: Deadline,
): Promise<WriteOutcome> {
  if (!OWN_BRANCH.test(req.branch)) return FAILED(`${req.branch} is not a Silica branch name`);
  const now = options.now ?? Date.now;
  const remote = options.remote ?? "origin";
  const ghPath = options.gh === undefined ? "gh" : options.gh;
  const at = (cwd: string): RunOptions => ({
    cwd,
    timeoutMs: Math.min(120_000, deadline.expiresAt - now()),
  });
  const expired = () => deadline.expiresAt - now() <= 0;
  const step = async (ran: Promise<Ran>, what: string): Promise<string> => {
    const r = await ran;
    if (!r.ok) throw new Error(`${what} failed: ${r.error}`);
    return r.stdout;
  };

  const top = await step(git(["rev-parse", "--show-toplevel"], at(options.repo)), "git rev-parse");
  const prefix = await step(git(["rev-parse", "--show-prefix"], at(options.repo)), "git rev-parse");
  const base = options.base ?? (await defaultBase(remote, at(top)));

  // An open pull request of this branch is the answer; nothing is pushed again.
  const ghReady = ghPath !== null && (await gh(ghPath, ["auth", "status"], at(top))).ok;
  if (ghPath !== null && ghReady) {
    const open = await gh(
      ghPath,
      ["pr", "list", "--head", req.branch, "--state", "open", "--json", "url", "--jq", ".[0].url"],
      at(top),
    );
    if (open.ok && open.stdout !== "") {
      return {
        status: "pr-opened",
        url: open.stdout,
        branch: req.branch,
        detail: "A pull request for this change is already open.",
      };
    }
  }
  if (expired()) return FAILED("the time limit was reached");

  await step(git(["fetch", "--quiet", remote, base], at(top)), "git fetch");
  const dir = join(
    options.worktrees,
    `${req.branch.replace("/", "-")}-${randomBytes(4).toString("hex")}`,
  );
  await mkdir(dirname(dir), { recursive: true });
  try {
    // Detached: no local branch is created or reset, so a branch of the same name checked out
    // elsewhere is never disturbed.
    await step(
      git(["worktree", "add", "--quiet", "--detach", dir, `${remote}/${base}`], at(top)),
      "git worktree add",
    );
    for (const edit of req.edits) {
      const file = join(dir, prefix, edit.path);
      let current: string | null = null;
      try {
        current = await readFile(file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const next =
        current === null || edit.previous === null
          ? current === edit.previous
            ? edit.next
            : undefined
          : onBase(current, edit.previous, edit.next);
      if (next === undefined) {
        return FAILED(
          `${edit.path} differs on ${remote}/${base} from the copy the change was made on`,
        );
      }
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, next);
    }
    await step(git(["add", "--all"], at(dir)), "git add");
    const staged = await git(["diff", "--cached", "--quiet"], at(dir));
    if (staged.ok) return FAILED(`${remote}/${base} already has this change`);
    // A machine with no git identity (a CI runner, a fresh install) would fail the commit; the
    // user's own identity is used whenever there is one.
    const identity = await git(["config", "user.email"], at(dir));
    const as =
      identity.ok && identity.stdout.trim()
        ? []
        : ["-c", "user.name=Silica", "-c", "user.email=silica@localhost"];
    await step(git([...as, "commit", "--quiet", "-m", req.commitMessage], at(dir)), "git commit");

    // Only a branch of Silica's own is overwritten: a stale remote branch of the same name must not
    // make the push fail, and nothing else on the remote is replaced.
    const listed = await step(
      git(["ls-remote", remote, `refs/heads/${req.branch}`], at(dir)),
      "git ls-remote",
    );
    const line = listed.split("\n").find((l) => l.endsWith(`\trefs/heads/${req.branch}`));
    const expect = line?.split(/\s/)[0] ?? "";
    await step(
      git(
        [
          "push",
          "--quiet",
          `--force-with-lease=${req.branch}:${expect}`,
          remote,
          `HEAD:refs/heads/${req.branch}`,
        ],
        at(dir),
      ),
      "git push",
    );

    if (ghPath !== null && ghReady && !expired()) {
      const made = await gh(
        ghPath,
        [
          "pr",
          "create",
          "--head",
          req.branch,
          "--base",
          base,
          "--title",
          req.title,
          "--body",
          req.body,
        ],
        at(dir),
      );
      const url = made.stdout.split("\n").at(-1) ?? "";
      if (made.ok && url !== "")
        return {
          status: "pr-opened",
          url,
          branch: req.branch,
          detail: "A pull request was opened.",
        };
      return {
        status: "queued",
        branch: req.branch,
        detail: `The branch ${req.branch} was pushed to ${remote}; the pull request could not be opened (${made.error}).`,
      };
    }
    return {
      status: "queued",
      branch: req.branch,
      detail: `The branch ${req.branch} was pushed to ${remote}. Open a pull request from it into ${base}${ghPath === null ? "" : " (gh is not installed or not signed in)"}.`,
    };
  } finally {
    await removeWorktree(dir, { cwd: top, timeoutMs: 30_000 });
  }
}

async function defaultBase(remote: string, run: RunOptions): Promise<string> {
  const head = await git(["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], run);
  const name = head.ok ? head.stdout.slice(remote.length + 1) : "";
  return name === "" ? "main" : name;
}

async function removeWorktree(dir: string, run: RunOptions): Promise<void> {
  await git(["worktree", "remove", "--force", dir], run);
  await rm(dir, { recursive: true, force: true });
  await git(["worktree", "prune"], run);
}

/** Where the bundle at `dir` sits in its repository (`sub/` or empty), or undefined outside one. */
export async function bundlePrefix(dir: string): Promise<string | undefined> {
  const r = await git(["rev-parse", "--show-prefix"], { cwd: dir, timeoutMs: 10_000 });
  return r.ok ? r.stdout : undefined;
}

/** The branch pull requests target by default: the remote's default branch, else `main`. */
export async function defaultBranch(dir: string, remote = "origin"): Promise<string> {
  return defaultBase(remote, { cwd: dir, timeoutMs: 10_000 });
}

/** The URL of the repository's `origin`, if it has one. */
export async function remoteUrl(dir: string, remote = "origin"): Promise<string | undefined> {
  const r = await git(["config", "--get", `remote.${remote}.url`], { cwd: dir, timeoutMs: 10_000 });
  return r.ok && r.stdout !== "" ? r.stdout : undefined;
}

/** Where git pushes to for a remote, after `pushurl` and `insteadOf` rewrites. */
export async function pushUrl(dir: string, remote = "origin"): Promise<string | undefined> {
  const r = await git(["remote", "get-url", "--push", remote], { cwd: dir, timeoutMs: 10_000 });
  return r.ok && r.stdout !== "" ? r.stdout : undefined;
}
