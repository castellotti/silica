import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetched, FetchFailure, WriteOutcome, WriteRequest, Writer } from "@castellotti/core";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, Engine, loadDeploymentConfig, upstreamWriter } from "../src/index.ts";
import { FIXTURE, git } from "./repos.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const REPO = "https://git.example.com/team-x/service-b";
const KEY = "services/service-b#retention";
const README = "# service-b\n\nA small service.\n\n## Running\n\nStart it with `npm start`.\n";

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

interface Deployed {
  engine: Engine;
  requests: WriteRequest[];
  reads: string[];
}

async function deploy(
  options: {
    upstream?: string;
    file?: Fetched | FetchFailure;
    outcome?: WriteOutcome;
    readOnly?: boolean;
    /** The store's `write` settings; by default it writes locally and never asks. */
    write?: string;
    confirm?: (req: WriteRequest) => Promise<boolean>;
  } = {},
): Promise<Deployed> {
  root = await mkdtemp(join(tmpdir(), "silica-upstream-"));
  await cp(FIXTURE, join(root, "store"), { recursive: true });
  const storeConfig = join(root, "store", ".silica", "config.yaml");
  await writeFile(
    storeConfig,
    (await readFile(storeConfig, "utf8")).replace(
      /^write: .*$/m,
      `write: ${options.write ?? "{ mode: local, attribution: none, confirm: never, automerge: never, gate: manual }"}`,
    ),
  );
  const upstream =
    options.upstream ?? `upstream:\n  repos:\n    - { repo: ${REPO}, writer: gitlab }\n`;
  await writeFile(
    join(root, "silica.config.yaml"),
    `stores:\n  - { id: main, path: store }\nstate: state\n${upstream}`,
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const requests: WriteRequest[] = [];
  const reads: string[] = [];
  const writer: Writer = {
    kind: "github",
    async propose(req) {
      requests.push(req);
      return (
        options.outcome ?? {
          status: "pr-opened",
          url: "https://git.example.com/team-x/service-b/pull/7",
          branch: req.branch,
          detail: "A pull request was opened.",
        }
      );
    },
  };
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.confirm ? { confirm: options.confirm } : {}),
    upstream: {
      fetch: async (_repo, recipe) => {
        reads.push(JSON.stringify(recipe));
        return (
          options.file ?? {
            ok: true,
            rev: "a".repeat(40),
            text: README,
            mediaType: "text/markdown",
          }
        );
      },
      writer: () => writer,
    },
  });
  engines.push(engine);
  return { engine, requests, reads };
}

const append = (text: string) => ({ kind: "append-section", heading: "Retention", text });

describe("upstream proposals", () => {
  it("proposes an edit that holds the attested value, and records where", async () => {
    const { engine, requests, reads } = await deploy();
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({
      outcome: "proposed",
      key: KEY,
      target: { repo: REPO, path: "README.md", heading: "Retention", level: 2 },
      proposal: { status: "pr-opened", url: "https://git.example.com/team-x/service-b/pull/7" },
    });
    expect(r.mode === "derived" || r.mode === "pinned").toBe(true);
    expect(JSON.parse(reads[0] ?? "{}")).toEqual({ kind: "git", repo: REPO, path: "README.md" });
    const [req] = requests;
    expect(req?.branch).toMatch(/^silica\/upstream-services-service-b-retention-[0-9a-f]{8}$/);
    expect(req?.title).toBe("Record: service-b: Retention");
    expect(req?.automerge).toBe(false);
    expect(req?.edits).toEqual([
      {
        path: "README.md",
        previous: README,
        next: `${README}\n## Retention\n\nRequest logs are kept for 30 days.\n`,
      },
    ]);
    // The store does not credit people, so the pull request does not name them.
    expect(req?.body).not.toContain("team-x");
    expect(req?.body).toContain("services/service-b#retention");
    expect(await engine.state.getUpstream("main", KEY)).toEqual({
      store: "main",
      key: KEY,
      repo: REPO,
      path: "README.md",
      heading: "Retention",
      level: 2,
      branch: req?.branch,
      url: "https://git.example.com/team-x/service-b/pull/7",
      at: "2026-12-01T12:00:00Z",
    });
  });

  it("reads and targets the configured base, or the ref given", async () => {
    const { engine, reads } = await deploy({
      upstream: `upstream:\n  repos:\n    - { repo: ${REPO}, writer: gitlab, base: develop }\n`,
    });
    const edit = append("Request logs are kept for 30 days.");
    const r = await engine.propose({
      fact: KEY,
      target: { repo: `${REPO}.git`, path: "README.md" },
      edit,
    });
    expect(r.target?.base).toBe("develop");
    await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md", ref: "release" },
      edit,
    });
    expect(reads.map((x) => JSON.parse(x).ref)).toEqual(["develop", "release"]);
  });

  it("refuses an edit that does not hold the value, naming what is missing", async () => {
    const { engine, requests } = await deploy();
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 14 days."),
    });
    expect(r).toMatchObject({ outcome: "rejected", reason: "not-in-source" });
    expect(r.missingTerms).toEqual(["30 days"]);
    expect(requests).toHaveLength(0);
    expect(await engine.state.getUpstream("main", KEY)).toBeUndefined();
  });

  it.each([
    [{ fact: "services/service-b#rate-limit" }, "not-attested"],
    [{ fact: "services/service-b#nothing" }, "unknown-fact"],
    [{ fact: "not a key" }, "invalid"],
    [
      { target: { repo: "https://git.example.com/team-x/other", path: "README.md" } },
      "repo-not-listed",
    ],
    [{ target: { repo: REPO, path: "package.json" } }, "invalid"],
    [{ target: { repo: REPO, path: "../README.md" } }, "invalid"],
    [{ target: { repo: REPO, path: "README.md", ref: "-x" } }, "invalid"],
    [{ edit: { kind: "append-section", heading: "", text: "x" } }, "invalid"],
    [{ edit: { kind: "replace-section", heading: "Nowhere", text: "30 days" } }, "edit-failed"],
    [{ edit: append("Ask alex@example.com: 30 days.") }, "invalid"],
  ])("refuses %j (%s)", async (change, reason) => {
    const { engine, requests } = await deploy();
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
      ...change,
    });
    expect(r.reason).toBe(reason);
    expect(r.outcome).not.toBe("proposed");
    expect(requests).toHaveLength(0);
  });

  it("refuses a lapsed attestation", async () => {
    const { engine } = await deploy();
    const text = await readFile(join(root, "store/services/service-b.md"), "utf8");
    await writeFile(
      join(root, "store/services/service-b.md"),
      text.replace('expires: "2027-11-01T10:00:00Z"', 'expires: "2026-11-30T10:00:00Z"'),
    );
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r.reason).toBe("lapsed");
  });

  it("says when the file cannot be read", async () => {
    const { engine } = await deploy({
      file: { ok: false, reason: "not-found", detail: "no such file" },
    });
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "rejected", reason: "source-unreachable" });
    expect(r.detail).toContain("no such file");
  });

  it("refuses a repository outside the deployment's egress bound before reading it", async () => {
    const { engine, reads } = await deploy({
      upstream: `egress:\n  allow:\n    - { kind: git, host: other.example.com }\nupstream:\n  repos:\n    - { repo: ${REPO}, writer: gitlab }\n`,
    });
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "source-not-allowed" });
    expect(reads).toHaveLength(0);
  });

  it("is off without an upstream section", async () => {
    const { engine, reads } = await deploy({ upstream: "" });
    expect(engine.upstreamRepos).toBe(0);
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "not-configured" });
    expect(reads).toHaveLength(0);
  });

  it("writes nothing when the engine is read-only, and records nothing", async () => {
    const { engine, requests } = await deploy({ readOnly: true });
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({
      outcome: "refused",
      reason: "cannot-write",
      proposal: { status: "disabled" },
    });
    expect(requests).toHaveLength(0);
    expect(await engine.state.getUpstream("main", KEY)).toBeUndefined();
  });

  it("proposes nothing from a store that does not write", async () => {
    const { engine, requests } = await deploy({
      write:
        "{ mode: disabled, attribution: none, confirm: never, automerge: never, gate: manual }",
    });
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "cannot-write" });
    expect(r.detail).toContain("does not write");
    expect(requests).toHaveLength(0);
  });

  it("asks first where the store says so, naming the repository", async () => {
    const write = "{ mode: local, attribution: none, confirm: interactive, gate: manual }";
    const unasked = await deploy({ write });
    const r = await unasked.engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "cannot-write" });
    expect(r.detail).toContain("Proposing the change needs your confirmation");
    expect(unasked.requests).toHaveLength(0);

    const asked: WriteRequest[] = [];
    const yes = await deploy({
      write,
      confirm: async (req) => {
        asked.push(req);
        return true;
      },
    });
    const ok = await yes.engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(ok.outcome).toBe("proposed");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.repo).toBe(REPO);
  });

  it("gives a proposal into another branch its own branch", async () => {
    const { engine, requests } = await deploy();
    const edit = append("Request logs are kept for 30 days.");
    await engine.propose({ fact: KEY, target: { repo: REPO, path: "README.md" }, edit });
    await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md", ref: "release" },
      edit,
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.branch).not.toBe(requests[1]?.branch);
  });

  it("reports a writer's failure and records nothing", async () => {
    const { engine } = await deploy({ outcome: { status: "failed", detail: "the API said no" } });
    const r = await engine.propose({
      fact: KEY,
      target: { repo: REPO, path: "README.md" },
      edit: append("Request logs are kept for 30 days."),
    });
    expect(r).toMatchObject({ outcome: "rejected", reason: "cannot-write" });
    expect(r.detail).toContain("the API said no");
    expect(await engine.state.getUpstream("main", KEY)).toBeUndefined();
  });
});

describe("upstream configuration", () => {
  async function load(yaml: string) {
    root = await mkdtemp(join(tmpdir(), "silica-upstream-"));
    await writeFile(join(root, "silica.config.yaml"), `stores: []\n${yaml}`);
    return loadDeploymentConfig(join(root, "silica.config.yaml"));
  }

  it("resolves a checkout against the configuration file", async () => {
    const loaded = await load(
      `upstream:\n  repos:\n    - { repo: ${REPO}, writer: local-git, checkout: work/service-b, base: main }\n`,
    );
    expect(loaded.config.upstream?.repos).toEqual([
      { repo: REPO, writer: "local-git", checkout: join(root, "work/service-b"), base: "main" },
    ]);
  });

  it.each([
    ["git@git.example.com:team-x/service-b.git", "github", "https URL"],
    ["https://user:secret@git.example.com/team-x/service-b", "gitlab", "https URL"],
    ["https://git.example.com/team-x/service-b?x=1", "gitlab", "https URL"],
    [REPO, "github", "github.com"],
    [REPO, "local-git", "checkout"],
    [REPO, "svn", "writer"],
  ])("refuses %s with %s", async (repo, writer, words) => {
    await expect(
      load(`upstream:\n  repos:\n    - { repo: "${repo}", writer: ${writer} }\n`),
    ).rejects.toThrow(words);
  });

  it("refuses a checkout without local-git, an unknown key and a repeated repository", async () => {
    await expect(
      load(`upstream:\n  repos:\n    - { repo: ${REPO}, writer: gitlab, checkout: x }\n`),
    ).rejects.toThrow("only with the local-git writer");
    await expect(load("upstream:\n  repos: []\n  extra: 1\n")).rejects.toThrow(ConfigError);
    await expect(
      load(
        `upstream:\n  repos:\n    - { repo: ${REPO}, writer: gitlab }\n    - { repo: ${REPO}, writer: gitlab }\n`,
      ),
    ).rejects.toThrow("duplicate repository");
  });
});

describe("upstream writers", () => {
  const settings = { credentials: {}, env: {}, now: () => NOW };

  /** A fetch that records what was asked and answers every call with an error. */
  function recorder() {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ message: "test double" }), { status: 500 });
    };
    return { calls, fetch };
  }

  const request = (path: string): WriteRequest => ({
    store: "main",
    changes: [],
    edits: [{ path, previous: README, next: `${README}\n## Retention\n\n30 days.\n` }],
    branch: "silica/upstream-test-12345678",
    automerge: false,
    commitMessage: "Record: test",
    title: "Record: test",
    body: "A test.",
  });

  it("uses the GitHub API with the deployment's credential", async () => {
    const { calls, fetch } = recorder();
    const writer = await upstreamWriter(
      { repo: "https://github.com/team-x/service-b", writer: "github" },
      {
        ...settings,
        credentials: { github: { tokenEnv: "TEST_GITHUB_TOKEN" } },
        env: { TEST_GITHUB_TOKEN: "t0ken" },
        worktrees: "/nonexistent",
        fetch,
      },
    );
    expect(writer.kind).toBe("github");
    const out = await writer.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(out.status).toBe("failed");
    expect(calls[0]?.url).toContain("/repos/team-x/service-b");
    expect(calls[0]?.auth).toContain("t0ken");
  });

  it("uses the GitLab API for a listed host, and refuses one that is not", async () => {
    const { calls, fetch } = recorder();
    const repo = { repo: "https://gitlab.example.com/team-x/service-b", writer: "gitlab" as const };
    const gitlab = { tokenEnv: "TEST_GITLAB_TOKEN", hosts: ["gitlab.example.com"] };
    const writer = await upstreamWriter(repo, {
      ...settings,
      credentials: { gitlab },
      env: { TEST_GITLAB_TOKEN: "t0ken" },
      worktrees: "/nonexistent",
      fetch,
    });
    expect(writer.kind).toBe("gitlab");
    await writer.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(calls[0]?.url).toContain(
      "https://gitlab.example.com/api/v4/projects/team-x%2Fservice-b",
    );
    const unlisted = await upstreamWriter(repo, {
      ...settings,
      credentials: { gitlab: { tokenEnv: "TEST_GITLAB_TOKEN" } },
      env: { TEST_GITLAB_TOKEN: "t0ken" },
      worktrees: "/nonexistent",
    });
    const out = await unlisted.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(out).toMatchObject({ status: "disabled" });
    expect(out.detail).toContain("not a GitLab repository");
  });

  it("says when a credential is missing", async () => {
    const writer = await upstreamWriter(
      { repo: "https://github.com/team-x/service-b", writer: "github" },
      { ...settings, worktrees: "/nonexistent" },
    );
    const out = await writer.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(out.detail).toContain("No GitHub credential");
  });

  it("pushes a branch from the checkout with local-git", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-upstream-"));
    const work = join(root, "work");
    const remote = join(root, "service-b.git");
    git(root, "init", "-q", "-b", "main", work);
    await writeFile(join(work, "README.md"), README);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "initial");
    git(root, "clone", "-q", "--bare", work, remote);
    const checkout = join(root, "checkout");
    git(root, "clone", "-q", remote, checkout);
    const repo = { repo: remote, writer: "local-git" as const, checkout };
    const writer = await upstreamWriter(repo, {
      ...settings,
      worktrees: join(root, "worktrees"),
      gh: null,
    });
    expect(writer.kind).toBe("local-git");
    const out = await writer.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(out).toMatchObject({ status: "queued", branch: "silica/upstream-test-12345678" });
    expect(git(remote, "show", "silica/upstream-test-12345678:README.md")).toContain("30 days.");
    expect(git(remote, "rev-parse", "main")).toBe(git(work, "rev-parse", "HEAD"));

    const elsewhere = await upstreamWriter(
      { ...repo, repo: "https://git.example.com/team-x/other" },
      { ...settings, worktrees: join(root, "worktrees"), gh: null },
    );
    const refused = await elsewhere.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(refused.detail).toContain("origin is not");

    // A push URL elsewhere would send the change to another repository.
    git(checkout, "remote", "set-url", "--push", "origin", join(root, "other.git"));
    const pushing = await upstreamWriter(repo, {
      ...settings,
      worktrees: join(root, "worktrees"),
      gh: null,
    });
    const astray = await pushing.propose(request("README.md"), { expiresAt: NOW + 60_000 });
    expect(astray.detail).toContain("origin is not");
  });
});
