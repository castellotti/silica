import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowRule, FetchCtx, SourceRecipe } from "@castellotti/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { classifyGitError, GitFetcher, type GitFetcherOptions } from "../src/git.ts";
import {
  git,
  gitBackend,
  makeCert,
  removeDir,
  resolver,
  startServer,
  type TestCert,
  type TestServer,
} from "./servers.ts";

const ctx = (ms = 20_000): FetchCtx => ({ deadline: { expiresAt: Date.now() + ms } });
const TOKEN = "s3cret-token-value";
const AUTH = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
const README_1 = "# Service A\n\nport 8080\n";
const README_2 = "# Service A\n\nport 9090\n";

let cert: TestCert;
let server: TestServer;
let root: string;
let work: string;
let served: string;
let port: number;
let host: string;
let first: string;
let head: string;
/** Commits of team-x/long.git, oldest first. */
const long: string[] = [];

beforeAll(async () => {
  cert = await makeCert();
  root = await mkdtemp(join(tmpdir(), "silica-gitf-"));
  work = join(root, "work");
  served = join(root, "served");
  await mkdir(work);
  await mkdir(join(served, "team-x"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  await writeFile(join(work, "README.md"), README_1);
  await writeFile(join(work, "config.json"), '{"port": 8080}');
  await writeFile(join(work, "big.txt"), "z".repeat(300));
  await writeFile(join(work, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await mkdir(join(work, "docs"));
  await writeFile(join(work, "docs", "guide.md"), "guide\n");
  await symlink("README.md", join(work, "link.md"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "one");
  git(work, "tag", "-a", "v1", "-m", "release 1");
  first = git(work, "rev-parse", "HEAD");
  await writeFile(join(work, "README.md"), README_2);
  git(work, "commit", "-q", "-am", "two");
  head = git(work, "rev-parse", "HEAD");
  for (const name of ["repo", "private"]) {
    const bare = join(served, "team-x", `${name}.git`);
    git(root, "clone", "-q", "--bare", work, bare);
    git(bare, "config", "uploadpack.allowFilter", "true");
  }

  // A repository with a longer history, and a second name (without .git) for team-x/repo.git.
  const longWork = join(root, "long-work");
  await mkdir(longWork);
  git(longWork, "init", "-q", "-b", "main");
  for (let i = 0; i < 10; i++) {
    await writeFile(join(longWork, "n.txt"), `${i}\n`);
    git(longWork, "add", "-A");
    git(longWork, "commit", "-q", "-m", `c${i}`);
    long.push(git(longWork, "rev-parse", "HEAD"));
  }
  const longBare = join(served, "team-x", "long.git");
  git(root, "clone", "-q", "--bare", longWork, longBare);
  git(longBare, "config", "uploadpack.allowFilter", "true");
  await symlink("repo.git", join(served, "team-x", "repo"));

  const backend = gitBackend(served);
  server = await startServer(cert, (req, res) => {
    const path = new URL(req.url ?? "/", "https://x").pathname;
    if (path.startsWith("/redirect/")) {
      res.writeHead(302, { location: (req.url ?? "").slice("/redirect".length) });
      res.end();
      return;
    }
    if (path.startsWith("/slow/")) return;
    if (path.startsWith("/team-x/private.git") && req.headers.authorization !== AUTH) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="test"' });
      res.end();
      return;
    }
    backend(req, res);
  });
  port = server.port;
  host = `git.example.com:${port}`;
});

afterAll(async () => {
  await server.close();
  await removeDir(root);
  await removeDir(cert.dir);
});

let cacheDir: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  server.requests.length = 0;
  cacheDir = await mkdtemp(join(tmpdir(), "silica-gitcache-"));
  saved = {
    SILICA_TEST_TOKEN: process.env.SILICA_TEST_TOKEN,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_DIR: process.env.GIT_DIR,
  };
});

afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await removeDir(cacheDir);
});

function fetcher(options: Partial<GitFetcherOptions> = {}) {
  const r = resolver({ "git.example.com": "127.0.0.1" });
  const allow: AllowRule[] = [{ kind: "git", host, repo: "team-x/*" }];
  const f = new GitFetcher({
    allow,
    cacheDir,
    resolve: r.resolve,
    addressAllowed: (a) => a === "127.0.0.1",
    caFile: cert.certFile,
    ...options,
  });
  return { f, calls: r.calls };
}

const src = (path: string, ref?: string, repo = "team-x/repo.git"): SourceRecipe => ({
  kind: "git",
  repo: `https://${host}/${repo}`,
  path,
  ...(ref !== undefined ? { ref } : {}),
});

describe("GitFetcher list", () => {
  it("lists the files of a repository at a ref, with the commit as its revision", async () => {
    const { f } = fetcher();
    expect(await f.list?.(src(".", "main"), ctx())).toEqual({
      ok: true,
      rev: head,
      paths: ["README.md", "big.txt", "config.json", "docs/guide.md", "latin1.txt"],
      truncated: false,
    });
  });

  it("lists one directory, with paths relative to it, and fetches no blob", async () => {
    const { f } = fetcher();
    expect(await f.list?.(src("docs", "main"), ctx())).toEqual({
      ok: true,
      rev: head,
      paths: ["guide.md"],
      truncated: false,
    });
    const repo = (await readdir(cacheDir)).find((name) => name.endsWith(".git")) ?? "";
    const objects = await readdir(join(cacheDir, repo, "objects", "pack"));
    expect(objects.some((name) => name.endsWith(".pack"))).toBe(true);
    // Symbolic links are not regular files and are not listed.
    const listed = await f.list?.(src(".", "main"), ctx());
    expect(listed && "paths" in listed ? listed.paths : []).not.toContain("link.md");
  });

  it("lists nothing for a directory that does not exist, and refuses a source off the allowlist", async () => {
    const { f } = fetcher();
    expect(await f.list?.(src("nowhere", "main"), ctx())).toMatchObject({ ok: true, paths: [] });
    expect(await f.list?.(src(".", "main", "other/repo.git"), ctx())).toMatchObject({
      ok: false,
      reason: "not-allowed",
    });
  });
});

describe("GitFetcher", () => {
  it("reads a file at a branch, with the commit id as its revision", async () => {
    const { f } = fetcher();
    expect(await f.fetch(src("README.md", "main"), ctx())).toEqual({
      ok: true,
      rev: head,
      text: README_2,
      mediaType: "text/markdown",
    });
    expect(await f.probe(src("README.md", "main"), ctx())).toEqual({ ok: true, rev: head });
  });

  it("reads the remote HEAD when no ref is given", async () => {
    const { f } = fetcher();
    expect(await f.fetch(src("config.json"), ctx())).toMatchObject({
      ok: true,
      rev: head,
      mediaType: "application/json",
    });
    expect(await f.probe(src("config.json"), ctx())).toEqual({ ok: true, rev: head });
  });

  it("reads an annotated tag as the commit it points to", async () => {
    const { f } = fetcher();
    expect(await f.fetch(src("README.md", "v1"), ctx())).toMatchObject({
      ok: true,
      rev: first,
      text: README_1,
    });
    expect(await f.probe(src("README.md", "v1"), ctx())).toEqual({ ok: true, rev: first });
    expect(await f.probe(src("README.md", "refs/tags/v1"), ctx())).toEqual({
      ok: true,
      rev: first,
    });
    // Read again from the cache: still the commit, not the tag object.
    expect(await f.fetch(src("README.md", "v1"), ctx())).toMatchObject({ ok: true, rev: first });
  });

  it("reads a full commit id, and probes it without any network activity", async () => {
    const { f, calls } = fetcher();
    expect(await f.probe(src("README.md", first), ctx())).toEqual({ ok: true, rev: first });
    expect(calls).toEqual([]);
    expect(server.requests).toEqual([]);
    expect(await f.fetch(src("README.md", first), ctx())).toMatchObject({
      ok: true,
      rev: first,
      text: README_1,
    });
  });

  it("fetches only what it needs: a shallow commit without blobs, then the one blob", async () => {
    const { f } = fetcher();
    await f.fetch(src("README.md", "main"), ctx());
    const repo = (await readdir(cacheDir)).find((name) => name.endsWith(".git")) ?? "";
    const packs = join(cacheDir, repo, "objects", "pack");
    const before = server.requests.length;
    // A second read of the same commit lists the remote ref and reuses the cached commit.
    expect(await f.fetch(src("config.json", "main"), ctx())).toMatchObject({ ok: true });
    const posts = server.requests.slice(before).filter((r) => r.method === "POST");
    // One ls-refs for the ref, one lazy fetch for the new blob; no second commit fetch.
    expect(posts.length).toBeLessThanOrEqual(2);
    expect((await readdir(packs)).length).toBeGreaterThan(0);
  });

  it("fetches an older commit by itself, not the history between it and the cached one", async () => {
    const { f } = fetcher();
    const longSrc = (ref: string) => src("n.txt", ref, "team-x/long.git");
    expect(await f.fetch(longSrc("main"), ctx())).toMatchObject({ ok: true, text: "9\n" });
    expect(await f.fetch(longSrc(long[2] as string), ctx())).toMatchObject({
      ok: true,
      text: "2\n",
    });
    const repo = (await readdir(cacheDir)).find((name) => name.endsWith(".git")) ?? "";
    const objects = git(
      join(cacheDir, repo),
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objecttype)",
    );
    expect(objects.split("\n").filter((t) => t === "commit")).toHaveLength(2);
  });

  it("uses one cache for a repository named with and without .git", async () => {
    const { f } = fetcher();
    expect(await f.fetch(src("README.md", "main", "team-x/repo.git"), ctx())).toMatchObject({
      ok: true,
    });
    expect(await f.fetch(src("README.md", "main", "team-x/repo"), ctx())).toMatchObject({
      ok: true,
    });
    expect((await readdir(cacheDir)).filter((name) => name.endsWith(".git"))).toHaveLength(1);
  });

  it("starts a cache again once it holds too many packs", async () => {
    const { f } = fetcher({ maxCachePacks: 1 });
    for (const [path, ref] of [
      ["README.md", "main"],
      ["config.json", "main"],
      ["README.md", "v1"],
      ["config.json", "v1"],
    ] as const) {
      expect(await f.fetch(src(path, ref), ctx())).toMatchObject({ ok: true });
    }
    const repo = (await readdir(cacheDir)).find((name) => name.endsWith(".git")) ?? "";
    const packs = (await readdir(join(cacheDir, repo, "objects", "pack"))).filter((p) =>
      p.endsWith(".pack"),
    );
    // A fresh cache holds the commit's pack and one blob's pack; without the cap there are more.
    expect(packs.length).toBeLessThanOrEqual(3);
  });

  it("starts its own time limit after waiting for its turn on a repository", async () => {
    // Every git call takes 0.25 s more; one cold read takes about 2 s, three in a row about 6 s.
    const slowGit = join(root, "slow-git.sh");
    await writeFile(slowGit, '#!/bin/sh\nsleep 0.25\nexec git "$@"\n', { mode: 0o755 });
    const { f } = fetcher({ gitPath: slowGit, timeoutMs: 4000 });
    const results = await Promise.all([
      f.fetch(src("README.md", "main"), ctx(30_000)),
      f.fetch(src("config.json", "v1"), ctx(30_000)),
      f.fetch(src("docs/guide.md", first), ctx(30_000)),
    ]);
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
  }, 30_000);

  it("sees a new commit on the next read", async () => {
    const { f } = fetcher();
    expect(await f.fetch(src("README.md", "main"), ctx())).toMatchObject({ rev: head });
    const bare = join(served, "team-x", "repo.git");
    await writeFile(join(work, "README.md"), "# Service A\n\nport 7070\n");
    git(work, "commit", "-q", "-am", "three");
    const third = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", bare, "main");
    try {
      expect(await f.probe(src("README.md", "main"), ctx())).toEqual({ ok: true, rev: third });
      expect(await f.fetch(src("README.md", "main"), ctx())).toMatchObject({
        rev: third,
        text: "# Service A\n\nport 7070\n",
      });
    } finally {
      git(work, "reset", "-q", "--hard", head);
      git(work, "push", "-q", "--force", bare, "main");
    }
  });

  it("reports a missing ref, a missing file, a directory and a symbolic link as not found", async () => {
    const { f } = fetcher();
    expect(await f.probe(src("README.md", "no-such-branch"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(src("README.md", "no-such-branch"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(src("missing.md", "main"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(src("docs", "main"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(src("link.md", "main"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(src("docs/guide.md", "main"), ctx())).toMatchObject({
      ok: true,
      text: "guide\n",
    });
  });

  it("refuses a file over the size limit and one that is not UTF-8", async () => {
    const { f } = fetcher({ maxBytes: 100 });
    expect(await f.fetch(src("big.txt", "main"), ctx())).toMatchObject({
      ok: false,
      reason: "too-large",
    });
    expect(await fetcher({ maxBytes: 300 }).f.fetch(src("big.txt", "main"), ctx())).toMatchObject({
      ok: true,
    });
    expect(await f.fetch(src("latin1.txt", "main"), ctx())).toMatchObject({
      ok: false,
      reason: "unsupported-media-type",
    });
  });

  it("serialises concurrent reads of one repository", async () => {
    const { f } = fetcher();
    const results = await Promise.all([
      f.fetch(src("README.md", "main"), ctx()),
      f.fetch(src("config.json", "main"), ctx()),
      f.fetch(src("README.md", "v1"), ctx()),
    ]);
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
  });

  describe("guard", () => {
    it("returns not-allowed for a repository off the allowlist without any network activity", async () => {
      const { f, calls } = fetcher();
      for (const recipe of [
        src("README.md", "main", "team-y/repo.git"),
        src("../README.md", "main"),
      ]) {
        expect(await f.fetch(recipe, ctx())).toMatchObject({ ok: false, reason: "not-allowed" });
        expect(await f.probe(recipe, ctx())).toMatchObject({ ok: false, reason: "not-allowed" });
      }
      expect(calls).toEqual([]);
      expect(server.requests).toEqual([]);
      expect(await readdir(cacheDir)).toEqual([]);
    });

    it("refuses ssh remotes", async () => {
      const { f, calls } = fetcher({ allow: [{ kind: "git", host: "git.example.com" }] });
      const ssh: SourceRecipe = {
        kind: "git",
        repo: "git@git.example.com:team-x/repo.git",
        path: "README.md",
      };
      expect(await f.fetch(ssh, ctx())).toMatchObject({ ok: false, reason: "not-allowed" });
      expect(calls).toEqual([]);
    });

    it("refuses refs that are not plain names", async () => {
      const { f, calls } = fetcher();
      for (const ref of ["-upload-pack=x", "main..other", "a b", "HEAD@{1}", "main^", "x:y"]) {
        expect(await f.fetch(src("README.md", ref), ctx())).toMatchObject({
          ok: false,
          reason: "not-allowed",
        });
      }
      expect(calls).toEqual([]);
    });

    it("refuses a host that resolves to loopback under the default address policy", async () => {
      const r = resolver({ "git.example.com": "127.0.0.1" });
      const f = new GitFetcher({
        allow: [{ kind: "git", host, repo: "team-x/*" }],
        cacheDir,
        resolve: r.resolve,
        caFile: cert.certFile,
      });
      expect(await f.probe(src("README.md", "main"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(await f.fetch(src("README.md", "main"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(server.requests).toEqual([]);
    });

    it("connects to the checked address, whatever the system resolver says", async () => {
      // git.example.com does not resolve on this machine; only the pinned address makes it work.
      const { f, calls } = fetcher();
      expect(await f.probe(src("README.md", "main"), ctx())).toMatchObject({ ok: true });
      expect(calls).toEqual(["git.example.com"]);
    });

    it("does not follow redirects", async () => {
      const { f } = fetcher({ allow: [{ kind: "git", host }] });
      const result = await f.probe(src("README.md", "main", "redirect/team-x/repo.git"), ctx());
      expect(result).toMatchObject({ ok: false, reason: "unreachable" });
      expect(server.requests.every((r) => r.path.startsWith("/redirect/"))).toBe(true);
    });

    it("ignores the user's git configuration and git environment", async () => {
      const config = join(root, "user.gitconfig");
      await writeFile(
        config,
        `[url "https://${host}/team-x/repo.git"]\n\tinsteadOf = https://${host}/team-x/alias.git\n`,
      );
      process.env.GIT_CONFIG_GLOBAL = config;
      process.env.GIT_DIR = join(served, "team-x", "repo.git");
      const { f } = fetcher();
      expect(await f.probe(src("README.md", "main", "team-x/alias.git"), ctx())).toMatchObject({
        ok: false,
        reason: "not-found",
      });
    });
  });

  describe("credentials", () => {
    const credentialed = (credentialHost: string) =>
      fetcher({ credentials: [{ host: credentialHost, env: "SILICA_TEST_TOKEN" }] }).f;

    it("sends the configured token to its host through askpass", async () => {
      process.env.SILICA_TEST_TOKEN = TOKEN;
      const f = credentialed(host);
      expect(await f.fetch(src("README.md", "main", "team-x/private.git"), ctx())).toMatchObject({
        ok: true,
        text: README_2,
      });
      // The token is in no file under the cache directory.
      for (const file of await listFiles(cacheDir)) {
        expect(await readFile(file, "latin1")).not.toContain(TOKEN);
      }
    });

    it("does not send a token configured for another host", async () => {
      process.env.SILICA_TEST_TOKEN = TOKEN;
      const f = credentialed("other.example.com");
      expect(await f.probe(src("README.md", "main", "team-x/private.git"), ctx())).toMatchObject({
        ok: false,
      });
      expect(server.requests.some((r) => r.headers.authorization !== undefined)).toBe(false);
    });

    it("fails without prompting when no token is set", async () => {
      delete process.env.SILICA_TEST_TOKEN;
      const f = credentialed(host);
      expect(await f.probe(src("README.md", "main", "team-x/private.git"), ctx())).toMatchObject({
        ok: false,
        reason: "unreachable",
      });
    });
  });

  describe("time limits", () => {
    it("reports a passed deadline without running git", async () => {
      const { f, calls } = fetcher();
      expect(await f.fetch(src("README.md", "main"), ctx(-1))).toMatchObject({
        ok: false,
        reason: "deadline",
      });
      expect(calls).toEqual([]);
    });

    it("stops a remote that does not answer", async () => {
      const { f } = fetcher({ allow: [{ kind: "git", host }] });
      const slow = src("README.md", "main", "slow/team-x/repo.git");
      expect(await f.probe(slow, ctx(500))).toMatchObject({ ok: false, reason: "deadline" });
      expect(
        await fetcher({ allow: [{ kind: "git", host }], timeoutMs: 500 }).f.probe(slow, ctx()),
      ).toMatchObject({
        ok: false,
        reason: "unreachable",
      });
    });
  });
});

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

describe("classifyGitError", () => {
  it.each([
    "fatal: couldn't find remote ref refs/heads/x",
    "remote: Repository 'https://git.example.com/team-x/r.git/' not found",
    "fatal: repository 'https://git.example.com/team-x/r.git/' not found",
    "fatal: unable to access 'https://git.example.com/team-x/r.git/': The requested URL returned error: 404",
    "fatal: remote error: upload-pack: not our ref 0123456789abcdef0123456789abcdef01234567",
  ])("reads %s as not-found", (stderr) => {
    expect(classifyGitError(stderr)).toMatchObject({ ok: false, reason: "not-found" });
  });

  it.each([
    "fatal: could not fetch 3a404bc0123456789abcdef0123456789abcdef0 from promisor remote",
    "fatal: unable to access 'https://git.example.com/team-x/r.git/': The requested URL returned error: 503",
    "fatal: unable to access 'https://git.example.com/404/r.git/': Could not resolve host",
    "fatal: Authentication failed for 'https://git.example.com/team-x/r.git/'",
    "error: object file not found",
    "",
  ])("reads %j as unreachable", (stderr) => {
    expect(classifyGitError(stderr)).toMatchObject({ ok: false, reason: "unreachable" });
  });
});
