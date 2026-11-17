// The whole write-back flow with no CI: a source changes, a lookup repairs the fact on a branch
// with the user's own git, the reviewer process checks the branch and merges it.

import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentFromEnv, Engine } from "@castellotti/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { type ForgeClient, type PullRequest, watch } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
let root: string;
const engines: Engine[] = [];

function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, env, encoding: "utf8" },
  ).trim();
}

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  await rm(root, { recursive: true, force: true });
});

describe("write-back flow end to end", () => {
  it("repairs a drifted fact on a branch, and the reviewer checks and merges it", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-e2e-"));
    const work = join(root, "work");
    const remote = join(root, "remote.git");
    const reviewer = join(root, "reviewer");
    await cp(FIXTURE, work, { recursive: true });
    const config = join(work, ".silica/config.yaml");
    await writeFile(
      config,
      (await readFile(config, "utf8"))
        .replace("mode: disabled", "mode: local")
        .replace("confirm: never", "confirm: never"),
    );
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "initial");
    git(root, "clone", "-q", "--bare", work, remote);
    git(work, "remote", "add", "origin", remote);
    git(work, "fetch", "-q", "origin");
    git(work, "branch", "-q", "--set-upstream-to=origin/main", "main");

    // 1. The source moves, on the default branch.
    const data = join(work, "snapshots/service-a/config.json");
    await writeFile(data, (await readFile(data, "utf8")).replace('"port": 8787', '"port": 9090'));
    git(work, "commit", "-q", "-am", "port moved");
    git(work, "push", "-q", "origin", "main");

    // 2. A lookup answers with the live value and proposes the repair on a branch.
    const loaded = deploymentFromEnv({
      SILICA_STORE_PATH: work,
      SILICA_STATE_DIR: join(root, "state"),
    });
    if (!loaded) throw new Error("no deployment");
    const engine = await Engine.start({
      ...loaded,
      clock: { now: () => new Date("2026-11-12T12:00:00Z") },
    });
    engines.push(engine);
    const result = await engine.lookup({ query: "service-a port", limit: 1 });
    const fact = result.facts.find((f) => f.key === "services/service-a#port");
    expect(fact).toMatchObject({ value: "9090", verdict: { level: "re-derived" } });
    expect(fact?.storeUpdate?.status).toBe("queued"); // pushed; no `gh` to open a pull request
    const branch = fact?.storeUpdate?.detail?.match(/silica\/[a-z0-9-]+/)?.[0];
    expect(branch).toBeDefined();
    expect(git(work, "status", "--porcelain")).toBe("");

    // Asking again does not make a second branch.
    await engine.lookup({ query: "service-a port", limit: 1 });
    expect(git(remote, "branch", "--list", "silica/*").split("\n")).toHaveLength(1);

    // 3. The reviewer process finds the pull request, checks it and merges it.
    git(root, "clone", "-q", remote, reviewer);
    const pr: PullRequest = {
      number: 1,
      headRef: branch as string,
      headSha: git(remote, "rev-parse", branch as string),
      baseRef: "main",
      baseSha: git(remote, "rev-parse", "main"),
      state: "open",
      labels: [],
    };
    const posted = new Map<string, string>();
    const merged: number[] = [];
    const forge: ForgeClient = {
      remote,
      getPr: async () => pr,
      listOpen: async () => (pr.state === "open" ? [pr] : []),
      comment: async (_n, marker, body) => void posted.set(marker, body),
      hasComment: async (_n, marker) => posted.has(marker),
      status: async () => undefined,
      setLabel: async () => undefined,
      approve: async () => undefined,
      merge: async (n) => {
        merged.push(n);
        pr.state = "merged";
        return { ok: true };
      },
    };
    await watch({
      repo: reviewer,
      forge,
      once: true,
      merge: true,
      clock: { now: () => new Date("2026-11-12T12:00:00Z") },
    });
    expect([...posted.values()][0]).toContain("## Silica check: passed");
    expect([...posted.values()][0]).toContain("services/service-a#port");
    expect(merged).toEqual([1]);
  });
});
