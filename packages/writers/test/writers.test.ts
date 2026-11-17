import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeSet, WriteRequest } from "@castellotti/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localGitWriter, recipeOf, recipeWriter } from "../src/index.ts";

const deadline = () => ({ expiresAt: Date.now() + 60_000 });

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: tmp } },
  ).trim();
}

let tmp: string;
let remote: string;
let work: string;

function request(over: Partial<WriteRequest> = {}): WriteRequest {
  const change = { store: "s", concept: "a", op: "update-fact", value: "9090" } as ChangeSet;
  return {
    store: "s",
    changes: [change],
    edits: [{ path: "a.md", previous: "port: 8080\n", next: "port: 9090\n" }],
    branch: "silica/a-port-1234abcd",
    automerge: false,
    commitMessage: "Update a#port from its source\n\nRe-derived.\n",
    title: "Update a#port from its source",
    body: "Body.\n",
    ...over,
  };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "silica-writers-"));
  remote = join(tmp, "remote.git");
  work = join(tmp, "work");
  await mkdir(work);
  git(tmp, "init", "-q", "--bare", "-b", "main", remote);
  git(work, "init", "-q", "-b", "main");
  await mkdir(join(work, "bundle"));
  await writeFile(join(work, "bundle", "a.md"), "port: 8080\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-q", "origin", "main");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A `gh` that is signed in; `pr list` prints `existing`, `pr create` prints a URL. */
async function fakeGh(existing = ""): Promise<string> {
  const path = join(tmp, "gh");
  await writeFile(
    path,
    `#!/bin/sh
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr list") echo "${existing}" ;;
  "pr create") echo "https://example.com/pr/7" ;;
esac
`,
  );
  await chmod(path, 0o755);
  return path;
}

const writer = (gh: string | null) =>
  localGitWriter({ repo: join(work, "bundle"), worktrees: join(tmp, "wt"), gh });

describe("local-git writer", () => {
  it("pushes a branch from a separate worktree and leaves the checkout clean", async () => {
    const out = await writer(await fakeGh()).propose(request(), deadline());
    expect(out).toMatchObject({ status: "pr-opened", url: "https://example.com/pr/7" });
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(await readFile(join(work, "bundle", "a.md"), "utf8")).toBe("port: 8080\n");
    expect(git(remote, "show", "silica/a-port-1234abcd:bundle/a.md")).toBe("port: 9090");
    expect(git(remote, "log", "-1", "--format=%s", "silica/a-port-1234abcd")).toBe(
      "Update a#port from its source",
    );
    expect(git(work, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("returns the pushed branch when gh is not available", async () => {
    const out = await writer(null).propose(request(), deadline());
    expect(out.status).toBe("queued");
    expect(out.branch).toBe("silica/a-port-1234abcd");
    expect(out.url).toBeUndefined();
    expect(git(remote, "rev-parse", "--verify", "silica/a-port-1234abcd")).toMatch(
      /^[0-9a-f]{40}$/,
    );
  });

  it("returns an open pull request without pushing again", async () => {
    const out = await writer(await fakeGh("https://example.com/pr/3")).propose(
      request(),
      deadline(),
    );
    expect(out).toMatchObject({ status: "pr-opened", url: "https://example.com/pr/3" });
    expect(git(remote, "branch", "--list", "silica/*")).toBe("");
  });

  it("is not stopped by a stale remote or local branch of the same name", async () => {
    git(work, "checkout", "-q", "-b", "silica/a-port-1234abcd");
    await writeFile(join(work, "stale.txt"), "old");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "stale");
    git(work, "push", "-q", "origin", "silica/a-port-1234abcd");
    git(work, "checkout", "-q", "main");
    const out = await writer(null).propose(request(), deadline());
    expect(out.status).toBe("queued");
    expect(git(remote, "ls-tree", "-r", "--name-only", "silica/a-port-1234abcd")).toBe(
      "bundle/a.md",
    );
    expect(git(remote, "show", "silica/a-port-1234abcd:bundle/a.md")).toBe("port: 9090");
  });

  it("leaves a same-named branch checked out in the store untouched", async () => {
    git(work, "checkout", "-q", "-b", "silica/a-port-1234abcd");
    const before = git(work, "rev-parse", "HEAD");
    const out = await writer(null).propose(request(), deadline());
    expect(out.status).toBe("queued");
    expect(git(work, "rev-parse", "HEAD")).toBe(before);
    expect(git(work, "branch", "--list", "silica/*")).toContain("silica/a-port-1234abcd");
    expect(git(work, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("accepts a branch whose slug is empty", async () => {
    const out = await writer(null).propose(request({ branch: "silica/-1234abcd" }), deadline());
    expect(out.status).toBe("queued");
  });

  it("can be repeated", async () => {
    const w = writer(null);
    expect((await w.propose(request(), deadline())).status).toBe("queued");
    expect((await w.propose(request(), deadline())).status).toBe("queued");
  });

  it("fails, and says why, when the file on the base is not the one the change was made on", async () => {
    const out = await writer(null).propose(
      request({ edits: [{ path: "a.md", previous: "other\n", next: "x\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("failed");
    expect(out.detail).toContain("a.md");
    expect(git(remote, "branch", "--list", "silica/*")).toBe("");
  });

  it("fails when the base already has the change", async () => {
    const out = await writer(null).propose(
      request({ edits: [{ path: "a.md", previous: "port: 8080\n", next: "port: 8080\n" }] }),
      deadline(),
    );
    expect(out).toMatchObject({ status: "failed" });
  });

  it("refuses a branch that is not one of Silica's", async () => {
    const out = await writer(null).propose(request({ branch: "main" }), deadline());
    expect(out.status).toBe("failed");
  });

  it("fails without throwing when the remote cannot be reached", async () => {
    git(work, "remote", "set-url", "origin", join(tmp, "missing.git"));
    const out = await writer(null).propose(request(), deadline());
    expect(out.status).toBe("failed");
  });

  it("creates a new file", async () => {
    const out = await writer(null).propose(
      request({ edits: [{ path: "b.md", previous: null, next: "new\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("queued");
    expect(git(remote, "show", "silica/a-port-1234abcd:bundle/b.md")).toBe("new");
  });
});

describe("recipe writer", () => {
  it("returns the steps in order, with the whole new file", async () => {
    const out = await recipeWriter({ base: "main", pathPrefix: "bundle/" }).propose(
      request(),
      deadline(),
    );
    expect(out.status).toBe("recipe");
    expect(out.recipe).toEqual([
      { op: "create_branch", branch: "silica/a-port-1234abcd", from: "main" },
      {
        op: "create_or_update_file",
        branch: "silica/a-port-1234abcd",
        path: "bundle/a.md",
        content: "port: 9090\n",
        message: "Update a#port from its source\n\nRe-derived.\n",
      },
      {
        op: "create_pull_request",
        head: "silica/a-port-1234abcd",
        base: "main",
        title: "Update a#port from its source",
        body: "Body.\n",
      },
    ]);
    expect(out.detail).toContain("1. Create branch silica/a-port-1234abcd from main.");
    expect(out.detail).toContain("write bundle/a.md (11 characters)");
  });

  it("writes one file step per edit", () => {
    const ops = recipeOf(
      request({
        edits: [
          { path: "a.md", previous: "x", next: "y" },
          { path: "log.md", previous: null, next: "z" },
        ],
      }),
      { base: "main" },
    );
    expect(ops.map((o) => o.op)).toEqual([
      "create_branch",
      "create_or_update_file",
      "create_or_update_file",
      "create_pull_request",
    ]);
  });
});
