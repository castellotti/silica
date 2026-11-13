import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LookupResult } from "@silica/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  deploymentFromEnv,
  Engine,
  loadDeploymentConfig,
  refreshDelay,
} from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

function clock(ms = NOW) {
  return { now: () => new Date(ms) };
}

/** A copy of the fixture store and a deployment file for it; returns the engine. */
async function deploy(
  options: { config?: string; clockMs?: number; edit?: (store: string) => Promise<void> } = {},
): Promise<{ engine: Engine; store: string; state: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-engine-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  await options.edit?.(store);
  await writeFile(
    join(root, "silica.config.yaml"),
    options.config ?? "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: clock(options.clockMs),
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  engines.push(engine);
  return { engine, store, state: join(root, "state") };
}

function fact(result: LookupResult, key: string) {
  const found = result.facts.find((f) => f.key === key);
  if (!found) throw new Error(`no ${key} in ${result.facts.map((f) => f.key).join(", ")}`);
  return found;
}

async function replace(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(path, text.replace(from, to));
}

describe("engine lookups over the fixture store", () => {
  it("re-derives, confirms pins and shows attestations", async () => {
    const { engine } = await deploy();
    const a = await engine.lookup({ query: "service-a port", limit: 3 });
    expect(a.coverage).toBe("covered");
    expect(a.summary).toContain(
      "[VERIFIED: re-derived] service-a (services/service-a#port)\n  8787\n",
    );
    const b = await engine.lookup({ query: "service-b rate limit retention", limit: 2 });
    expect(fact(b, "services/service-b#rate-limit").verdict.level).toBe("unchanged");
    expect(fact(b, "services/service-b#retention").verdict.level).toBe("attested");
    expect(b.summary).toContain("[VERIFIED: unchanged] service-b (services/service-b#rate-limit)");
    expect(b.summary).toContain(
      "[ATTESTED until 2027-11-01T10:00:00Z] service-b (services/service-b#retention)",
    );
    expect(b.capabilities).toEqual({ llm: false, write: "disabled" });
  });

  it("reports drift with the live value, without writing or recording a gap", async () => {
    const { engine, store } = await deploy({
      edit: (s) =>
        replace(join(s, "snapshots/service-a/config.json"), '"port": 8787', '"port": 9090'),
    });
    const before = await readFile(join(store, "services/service-a.md"), "utf8");
    const result = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(fact(result, "services/service-a#port")).toMatchObject({
      value: "8787",
      verdict: { level: "unverified", problem: "drifted", liveValue: "9090" },
      storeUpdate: { status: "disabled" },
    });
    expect(result.research).toBeUndefined();
    expect(result.summary).toContain("[UNVERIFIED: source changed]");
    expect(await readFile(join(store, "services/service-a.md"), "utf8")).toBe(before);
    await engine.settled();
    expect(await engine.state.listGaps()).toEqual([]);
  });

  it("labels reworded prose as terms present, and changed numbers as stale", async () => {
    const limits = "snapshots/service-b/limits.markdown";
    const original =
      "Clients are limited to 100 requests per minute, with bursts of up to 20 requests.";
    const reworded = await deploy({
      edit: (s) =>
        replace(
          join(s, limits),
          original,
          "No client may exceed 100 requests per minute; bursts of 20 are fine.",
        ),
    });
    const r = await reworded.engine.lookup({ query: "service-b rate limit", limit: 1 });
    expect(fact(r, "services/service-b#rate-limit").verdict.level).toBe("terms-present");
    expect(r.summary).toContain("[TERMS PRESENT — not verified]");
    expect(r.research?.needed).toBe(true);
    await reworded.engine.settled();
    reworded.engine.close();
    await rm(root, { recursive: true, force: true });

    const changed = await deploy({
      edit: (s) =>
        replace(
          join(s, limits),
          original,
          "Clients are limited to 50 requests per minute, with bursts of up to 10 requests.",
        ),
    });
    const c = await changed.engine.lookup({ query: "service-b rate limit", limit: 1 });
    expect(fact(c, "services/service-b#rate-limit").verdict).toMatchObject({
      level: "unverified",
      problem: "stale",
    });
    expect(c.summary).toContain("[UNVERIFIED: source changed, terms missing]");
  });

  it("labels an expired attestation and records a gap for it", async () => {
    const { engine } = await deploy({ clockMs: Date.parse("2028-01-01T00:00:00Z") });
    const result = await engine.lookup({ query: "service-b retention", limit: 1 });
    expect(fact(result, "services/service-b#retention").verdict.problem).toBe("expired");
    expect(result.summary).toContain("[UNVERIFIED: attestation expired]");
    await engine.settled();
    expect(await engine.state.listGaps()).toMatchObject([
      { concept: "services/service-b", count: 1 },
    ]);
  });

  it("labels a source region that is gone and records a gap", async () => {
    const { engine } = await deploy({
      edit: (s) =>
        replace(join(s, "snapshots/service-a/README.markdown"), "## Building", "## Compiling"),
    });
    const result = await engine.lookup({ query: "service-a build command", limit: 1 });
    expect(fact(result, "services/service-a#build-command").verdict.problem).toBe("extract-failed");
    expect(result.summary).toContain("[UNVERIFIED: source region not found]");
    expect(result.research?.needed).toBe(true);
  });

  it("labels sources the deployment does not allow, without a gap", async () => {
    const { engine } = await deploy({
      config:
        "stores:\n  - { id: main, path: store }\nstate: state\negress: { allow: [{ kind: http, host: docs.example.com }] }\n",
    });
    const result = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(fact(result, "services/service-a#port").verdict.problem).toBe("source-not-allowed");
    expect(result.summary).toContain("[UNVERIFIED: source not allowed]");
    expect(result.research).toBeUndefined();
  });

  it("labels an unreachable web source, without a gap", async () => {
    const { engine } = await deploy({
      edit: (s) =>
        writeFile(
          join(s, "services/service-c.md"),
          [
            "---",
            "type: Service",
            "title: service-c",
            "timeout: 30s",
            "sources:",
            "  - { id: docs, resource: 'https://docs.example.com/service-c' }",
            "x-silica:",
            "  v: 1",
            "  sources:",
            "    docs: { kind: http, url: 'https://docs.example.com/service-c' }",
            "  facts:",
            "    - { id: timeout, at: { field: timeout }, source: docs, mode: derived, extract: { kind: whole } }",
            "---",
            "",
            "# service-c",
            "",
          ].join("\n"),
        ),
    });
    const result = await engine.lookup({ query: "service-c timeout", limit: 1 });
    expect(fact(result, "services/service-c#timeout").verdict.problem).toBe("source-unreachable");
    expect(result.summary).toContain("[UNVERIFIED: source unreachable]");
    expect(result.research).toBeUndefined();
  });

  it("labels a fact without a source and records a gap", async () => {
    const { engine } = await deploy();
    const result = await engine.lookup({ query: "onboarding guide", limit: 1 });
    expect(result.facts[0]?.verdict.problem).toBe("no-source");
    expect(result.summary).toContain("[UNVERIFIED: no source]");
    expect(result.research?.needed).toBe(true);
  });

  it("labels a placeholder fact and a question the store does not cover", async () => {
    const { engine } = await deploy();
    const owner = await engine.lookup({ query: "service-b owner", limit: 1 });
    expect(owner.summary).toContain(
      "[UNVERIFIED: not in the store] service-b (services/service-b#owner)",
    );
    const none = await engine.lookup({ query: "quokka migrations" });
    expect(none.coverage).toBe("not-covered");
    expect(none.facts).toEqual([]);
    expect(none.research?.needed).toBe(true);
  });

  it("labels a lookup that runs out of time", async () => {
    const { engine } = await deploy();
    const result = await engine.lookup({ query: "service-a port", limit: 1 }, 0);
    expect(result.summary).toContain("[UNVERIFIED: time limit reached]");
  });

  it("does not corrupt state under concurrent lookups", async () => {
    const { engine } = await deploy();
    const queries = ["service-a port", "service-b owner", "quokka migrations", "onboarding guide"];
    await Promise.all(
      Array.from({ length: 24 }, (_, i) => engine.lookup({ query: queries[i % 4] as string })),
    );
    await engine.settled();
    const counters = await engine.state.counters();
    expect(counters.days["2026-11-12"]?.lookups).toBe(24);
    const gaps = await engine.state.listGaps();
    expect(gaps.map((g) => g.count).reduce((a, b) => a + b, 0)).toBe(
      counters.days["2026-11-12"]?.researchNeeded,
    );
    expect(engine.state.problems()).toEqual([]);
  });

  it("keeps no query text in any state file", async () => {
    const { engine, state } = await deploy();
    const queries = [
      "Which team maintains the quokkas in production?",
      "What port does service-a listen on by default?",
      "Who owns service-b, and since when?",
    ];
    for (const query of queries) await engine.lookup({ query });
    await engine.settled();
    const text = (await files(state)).join("\n");
    expect(text.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(text).not.toContain(query);
      // No two consecutive words of a question survive, and no unstemmed distinctive word.
      const words = query.split(/\s+/);
      for (let i = 0; i + 1 < words.length; i++)
        expect(text).not.toContain(`${words[i]} ${words[i + 1]}`);
    }
    // Gap terms are stemmed: a word whose stem differs is never stored as typed.
    for (const word of ["quokkas", "maintains"]) {
      expect(text).not.toContain(word);
    }
  });
});

describe("managed clones", () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  }

  it("clones a remote store into the state directory and refreshes it", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-clone-"));
    const work = join(root, "work");
    await cp(FIXTURE, work, { recursive: true });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "store");
    const remote = join(root, "remote.git");
    git(root, "clone", "-q", "--bare", work, remote);
    await writeFile(
      join(root, "silica.config.yaml"),
      `stores:\n  - { id: main, remote: ${JSON.stringify(remote)}, branch: main, refresh: 1h }\nstate: state\n`,
    );
    const engine = await Engine.start({
      ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
      clock: clock(),
    });
    engines.push(engine);
    const [status] = engine.stores();
    expect(status).toMatchObject({
      id: "main",
      managed: true,
      root: join(root, "state", "stores", "main"),
    });
    expect(status?.refreshError).toBeUndefined();
    const first = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(first.storeRevision).toBe(git(work, "rev-parse", "HEAD"));

    await replace(join(work, "snapshots/service-a/config.json"), '"port": 8787', '"port": 9090');
    git(work, "commit", "-q", "-am", "port");
    git(work, "push", "-q", remote, "main");
    await engine.refresh();
    const second = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(second.storeRevision).toBe(git(work, "rev-parse", "HEAD"));
    expect(fact(second, "services/service-a#port").verdict.liveValue).toBe("9090");
  });

  it("reports a remote that cannot be cloned instead of failing to start", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-clone-"));
    await writeFile(
      join(root, "silica.config.yaml"),
      `stores:\n  - { id: main, remote: ${JSON.stringify(join(root, "missing.git"))} }\nstate: state\n`,
    );
    const engine = await Engine.start(await loadDeploymentConfig(join(root, "silica.config.yaml")));
    engines.push(engine);
    expect(engine.stores()[0]?.refreshError).toMatch(/git clone failed/);
  });
});

describe("refresh timer", () => {
  it("never asks Node for a delay it would cut to 1 ms", () => {
    expect(refreshDelay(60_000)).toBe(60_000);
    expect(refreshDelay(30 * 24 * 3600 * 1000)).toBe(2 ** 31 - 1);
  });
});

describe("configuration", () => {
  it("resolves relative paths against the configuration file", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-config-"));
    await writeFile(
      join(root, "silica.config.yaml"),
      "stores:\n  - { id: main, path: ./kb }\nstate: ./state\n",
    );
    const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
    expect(loaded.config.stores[0]?.path).toBe(join(root, "kb"));
    expect(loaded.stateDir).toBe(join(root, "state"));
  });

  it("rejects an invalid configuration with every problem listed", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-config-"));
    await writeFile(join(root, "silica.config.yaml"), "stores:\n  - { id: Main }\nbogus: 1\n");
    const error = await loadDeploymentConfig(join(root, "silica.config.yaml")).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues.length).toBeGreaterThanOrEqual(2);
    await writeFile(join(root, "bad.yaml"), "stores: [\n");
    await expect(loadDeploymentConfig(join(root, "bad.yaml"))).rejects.toThrow(ConfigError);
  });

  it("builds a single-store deployment from the environment", () => {
    expect(deploymentFromEnv({}, "/work")).toBeUndefined();
    const loaded = deploymentFromEnv(
      { SILICA_STORE_PATH: "kb", SILICA_STATE_DIR: "/var/silica" },
      "/work",
    );
    expect(loaded?.config.stores).toEqual([{ id: "main", path: "/work/kb" }]);
    expect(loaded?.stateDir).toBe("/var/silica");
    const xdg = deploymentFromEnv({ SILICA_STORE_PATH: "/kb", XDG_STATE_HOME: "/xdg" }, "/work");
    expect(xdg?.stateDir).toBe("/xdg/silica");
  });
});

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (entry.isFile()) out.push(await readFile(path, "utf8"));
  }
  return out;
}
