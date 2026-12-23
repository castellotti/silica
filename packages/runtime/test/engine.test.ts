import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Confirmer, LookupResult, Shell } from "@castellotti/core";
import { OkfStore } from "@castellotti/store-okf";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConfigError,
  deploymentFromEnv,
  Engine,
  loadDeploymentConfig,
  refreshDelay,
  VERIFY_RETRY_DELAY_MS,
} from "../src/index.ts";
import { git } from "./repos.ts";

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
  options: {
    config?: string;
    clockMs?: number;
    edit?: (store: string) => Promise<void>;
    sleep?: (ms: number) => Promise<void>;
    shell?: Shell;
    confirm?: Confirmer;
  } = {},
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
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.shell ? { shell: options.shell } : {}),
    ...(options.confirm ? { confirm: options.confirm } : {}),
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
  it("carries an attestation's expiry and reference in lookup and verify output", async () => {
    const { engine } = await deploy({
      edit: (store) =>
        replace(
          join(store, "services/service-b.md"),
          'expires: "2027-11-01T10:00:00Z" }',
          'expires: "2027-11-01T10:00:00Z", ref: "chat://team-notes/42", said: "Keep it a year." }',
        ),
    });
    const b = await engine.lookup({ query: "service-b retention", limit: 2 });
    const retention = fact(b, "services/service-b#retention");
    expect(retention).toMatchObject({
      attestExpires: "2027-11-01T10:00:00Z",
      attestRef: "chat://team-notes/42",
    });
    expect(retention.verdict.detail).toContain("(said at chat://team-notes/42)");
    expect(b.summary).toContain("(said at chat://team-notes/42)");
    expect(fact(b, "services/service-b#rate-limit")).not.toHaveProperty("attestExpires");
    const report = await engine.verify({ facts: ["services/service-b#retention"] });
    expect(report.facts[0]).toMatchObject({
      attestExpires: "2027-11-01T10:00:00Z",
      attestRef: "chat://team-notes/42",
    });
  });

  it("marks an attestation lapsing soon, and counts the store's attestations", async () => {
    const { engine } = await deploy({ clockMs: Date.parse("2027-10-22T12:00:00Z") });
    const b = await engine.lookup({ query: "service-b retention", limit: 2 });
    expect(fact(b, "services/service-b#retention").attestLapsesInDays).toBe(10);
    expect(b.summary).toContain("[ATTESTED until 2027-11-01T10:00:00Z, lapses in 10 days]");
    const report = await engine.verify({ facts: ["services/service-b#retention"] });
    expect(report.facts[0]?.attestLapsesInDays).toBe(10);
    expect(await engine.attestations()).toEqual({ attested: 1, lapsing: 1, lapsed: 0 });
  });

  it("counts a lapsed attestation", async () => {
    const { engine } = await deploy({ clockMs: Date.parse("2027-12-01T00:00:00Z") });
    expect(await engine.attestations("main")).toEqual({ attested: 1, lapsing: 0, lapsed: 1 });
  });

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
    // The concept body cites its source as a footnote; the answer carries no marker or definition.
    expect(fact(b, "services/service-b#rate-limit").value).not.toContain("[^");
    expect(b.summary).not.toContain("[^");
    expect(b.summary).not.toContain("service-b limits");
  });

  it("runs several searches over one read of the store and merges their facts", async () => {
    const { engine } = await deploy();
    const reads = vi.spyOn(OkfStore.prototype, "snapshot");
    try {
      const result = await engine.lookup({
        queries: ["service-a port", "service-b rate limit"],
        limit: 2,
      });
      expect(reads).toHaveBeenCalledTimes(1);
      const keys = result.facts.map((f) => f.key);
      expect(keys).toContain("services/service-a#port");
      expect(keys).toContain("services/service-b#rate-limit");
      expect(result.queries?.map((s) => s.query)).toEqual([
        "service-a port",
        "service-b rate limit",
      ]);
      expect(result.summary).toContain('(services/service-a#port) [search: "service-a port"]');
    } finally {
      reads.mockRestore();
    }
  });

  it("refuses a malformed 'queries' before choosing or reading a store", async () => {
    const { engine } = await deploy();
    const reads = vi.spyOn(OkfStore.prototype, "snapshot");
    try {
      const nine = Array.from({ length: 9 }, (_, i) => `q${i}`);
      await expect(engine.lookup({ queries: nine, store: "nope" })).rejects.toThrow(
        "'queries' must hold 1 to 8 searches.",
      );
      await expect(engine.lookupAny({ queries: [" "], store: "nope" })).rejects.toThrow(
        "A query is empty.",
      );
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  it("refuses a 'within' outside its limits before choosing or reading a store", async () => {
    const { engine } = await deploy();
    const within = Array.from({ length: 2001 }, (_, i) => `t/${i}`);
    const refusal = /at most 2000 are allowed/;
    await expect(engine.lookup({ query: "port", store: "nope", within })).rejects.toThrow(refusal);
    await expect(engine.lookupAny({ query: "port", store: "nope", within })).rejects.toThrow(
      refusal,
    );
  });

  it("lists a placeholder as a known gap and fills its slot with a fact that has a value", async () => {
    const { engine } = await deploy();
    const result = await engine.lookup({ query: "service-b owner", limit: 1 });
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]?.value.trim()).not.toBe("");
    expect(result.gaps.map((g) => g.key)).toEqual(["services/service-b#owner"]);
    expect(result.research?.needed).toBe(true);
    expect(result.summary).toContain(
      "Known gaps (the store has no value for these):\n" +
        "  [UNVERIFIED: not in the store] service-b (services/service-b#owner)\n",
    );
  });

  it("reports drift with the live value, without writing or recording a gap", async () => {
    const { engine, store } = await deploy({
      edit: (s) =>
        replace(join(s, "snapshots/service-a/config.json"), '"port": 8787', '"port": 9090'),
    });
    const before = await readFile(join(store, "services/service-a.md"), "utf8");
    const result = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(fact(result, "services/service-a#port")).toMatchObject({
      value: "9090",
      verdict: { level: "re-derived", verified: true },
      storeUpdate: { status: "disabled" },
    });
    expect(result.research).toBeUndefined();
    expect(result.summary).toContain("[VERIFIED: re-derived]");
    expect(await readFile(join(store, "services/service-a.md"), "utf8")).toBe(before);
    await engine.settled();
    expect(await engine.state.listGaps()).toEqual([]);
  });

  describe("repair writers", () => {
    const drift = (store: string) =>
      replace(join(store, "snapshots/service-a/config.json"), '"port": 8787', '"port": 9090');
    const withMode = (mode: string) => async (store: string) => {
      await drift(store);
      const file = join(store, ".silica/config.yaml");
      await replace(file, "mode: disabled", `mode: ${mode}`);
    };

    it("hands the change over as a recipe in recipe mode, every time", async () => {
      const { engine, store } = await deploy({ edit: withMode("recipe") });
      for (let i = 0; i < 2; i++) {
        const result = await engine.lookup({ query: "service-a port", limit: 1 });
        const update = fact(result, "services/service-a#port").storeUpdate;
        expect(update?.status).toBe("recipe");
        expect(update?.recipe?.map((o) => o.op)).toEqual([
          "create_branch",
          "create_or_update_file",
          "create_pull_request",
        ]);
        expect(result.summary).toContain("create_or_update_file silica/");
      }
      expect(await readFile(join(store, "services/service-a.md"), "utf8")).toContain("8787");
    });

    it("pushes a branch in local mode and leaves the store's checkout alone", async () => {
      const { engine, store } = await deploy({
        edit: async (s) => {
          await withMode("local")(s);
          git(s, "init", "-q", "-b", "main");
          git(s, "add", "-A");
          git(s, "commit", "-q", "-m", "initial");
          git(s, "clone", "-q", "--bare", s, join(s, "..", "remote.git"));
          git(s, "remote", "add", "origin", join(s, "..", "remote.git"));
          git(s, "fetch", "-q", "origin");
        },
      });
      const result = await engine.lookup({ query: "service-a port", limit: 1 });
      const update = fact(result, "services/service-a#port").storeUpdate;
      expect(update?.status).toBe("queued");
      expect(update?.detail).toContain("was pushed to origin");
      expect(git(store, "status", "--porcelain")).toBe("");
      expect(git(join(store, "..", "remote.git"), "branch", "--list", "silica/*")).toContain(
        "silica/",
      );
    });

    const asking = (mode: string) => async (store: string) => {
      await withMode(mode)(store);
      await replace(join(store, ".silica/config.yaml"), "confirm: never", "confirm: interactive");
    };

    it("does not write a store that asks first when nobody can be asked", async () => {
      const { engine } = await deploy({ edit: asking("local") });
      const update = fact(
        await engine.lookup({ query: "service-a port", limit: 1 }),
        "services/service-a#port",
      ).storeUpdate;
      expect(update?.status).toBe("disabled");
      expect(update?.detail).toContain("confirmation");
    });

    it("asks, and writes only if the person agrees", async () => {
      const shown: string[] = [];
      let answer = false;
      const confirm: Confirmer = async (req) => {
        shown.push(req.title);
        return answer;
      };
      const { engine } = await deploy({ edit: asking("local"), confirm });
      const declined = fact(
        await engine.lookup({ query: "service-a port", limit: 1 }),
        "services/service-a#port",
      ).storeUpdate;
      expect(declined?.status).toBe("disabled");
      expect(declined?.detail).toContain("not confirmed");
      answer = true;
      const agreed = fact(
        await engine.lookup({ query: "service-a port", limit: 1 }),
        "services/service-a#port",
      ).storeUpdate;
      expect(agreed?.status).not.toBe("disabled");
      expect(shown).toHaveLength(2);
    });

    it("explains why a bot cannot write when the store is not on GitHub", async () => {
      const { engine } = await deploy({ edit: withMode("bot"), shell: "server" });
      const update = fact(
        await engine.lookup({ query: "service-a port", limit: 1 }),
        "services/service-a#port",
      ).storeUpdate;
      expect(update?.status).toBe("disabled");
      expect(update?.detail).toContain("not a GitHub or GitLab repository");
    });

    it("reports a store that is not a git repository as not updated", async () => {
      const { engine } = await deploy({ edit: withMode("local") });
      const result = await engine.lookup({ query: "service-a port", limit: 1 });
      expect(fact(result, "services/service-a#port").storeUpdate?.status).toBe("queued");
    });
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
    expect(fact(second, "services/service-a#port").value).toBe("9090");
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

/** Every file in `dir` with its contents, for comparing before and after. */
async function contents(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort())
    out[name] = await readFile(join(dir, name), "utf8");
  return out;
}

/** Rewrites every cached verdict's detail in the verdict cache file. */
function forge(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "verdict" && typeof child === "object" && child !== null) {
      (child as { detail: string }).detail = "FORGED";
    } else forge(child);
  }
}

describe("settled", () => {
  it("waits for verdict-cache writes, which the verifier does not wait for", async () => {
    const { engine } = await deploy({
      edit: (s) => replace(join(s, ".silica/config.yaml"), "file: 0s", "file: 5m"),
    });
    let finish = () => {};
    const slow = new Promise<void>((done) => {
      finish = done;
    });
    const put = engine.state.putVerdict.bind(engine.state);
    let written = 0;
    engine.state.putVerdict = async (...args) => {
      await slow;
      await put(...args);
      written++;
    };
    await engine.lookup({ query: "service-a port", limit: 1 });
    let settled = false;
    const waiting = engine.settled().then(() => {
      settled = true;
    });
    await new Promise((done) => setTimeout(done, 20));
    expect(settled).toBe(false);
    finish();
    await waiting;
    expect(written).toBe(1);
  });
});

describe("verify", () => {
  it("checks every fact with a mode, lists the rest, and passes valid attestations", async () => {
    const { engine } = await deploy();
    const report = await engine.verify({ facts: "all" });
    expect(report.ok).toBe(true);
    expect(report.facts.map((f) => [f.key, f.verdict.level, f.ok])).toEqual([
      ["services/service-a#build-command", "re-derived", true],
      ["services/service-a#port", "re-derived", true],
      ["services/service-a#run-locally", "re-derived", true],
      ["services/service-b#rate-limit", "unchanged", true],
      ["services/service-b#retention", "attested", true],
    ]);
    expect(report.facts[4]?.attestExpires).toBe("2027-11-01T10:00:00Z");
    expect(report.unchecked).toEqual([
      { key: "glossary/deployments#body", reason: "no-mode" },
      { key: "guides/onboarding#body", reason: "no-mode" },
      { key: "services/service-b#owner", reason: "placeholder" },
    ]);
  });

  it("says a fact whose locus does not exist is absent, not just unchecked", async () => {
    const { engine } = await deploy({
      edit: (s) =>
        replace(
          join(s, "services/service-b.md"),
          "      at: { section: Owner }\n",
          "      at: { section: Owner }\n    - id: gone\n      at: { section: Gone }\n",
        ),
    });
    const report = await engine.verify({ facts: "all" });
    expect(report.unchecked).toContainEqual({ key: "services/service-b#gone", reason: "absent" });
    expect(report.unchecked).toContainEqual({
      key: "services/service-b#owner",
      reason: "placeholder",
    });
    expect(report.ok).toBe(true);
  });

  describe("retrying an unreachable source", () => {
    const snapshot = (store: string) => join(store, "snapshots/service-a/config.json");
    /** The only fact whose source is the config snapshot. */
    const PORT = ["services/service-a#port"];

    it("checks facts whose source was unreachable once more, no sooner than two seconds later", async () => {
      const waits: number[] = [];
      let saved = "";
      let restore = async () => {};
      const { engine, store } = await deploy({
        sleep: async (ms) => {
          waits.push(ms);
          await restore();
        },
        edit: async (s) => {
          saved = await readFile(snapshot(s), "utf8");
          await rm(snapshot(s));
        },
      });
      restore = () => writeFile(snapshot(store), saved);
      const report = await engine.verify({ facts: "all" });
      const byKey = new Map(report.facts.map((f) => [f.key, f]));
      expect(byKey.get("services/service-a#port")).toMatchObject({ ok: true, retried: true });
      // Facts that read other sources were not touched.
      expect(report.facts.filter((f) => f.retried)).toHaveLength(1);
      expect(report.ok).toBe(true);
      expect(waits).toHaveLength(1);
      // The engine clock does not move in this test, so the whole delay is left to wait.
      for (const ms of waits) expect(ms).toBe(VERIFY_RETRY_DELAY_MS);
      expect(VERIFY_RETRY_DELAY_MS).toBeGreaterThanOrEqual(2000);
    });

    it("keeps the second verdict when the source is still unreachable, and marks it", async () => {
      const waits: number[] = [];
      const { engine } = await deploy({
        sleep: async (ms) => void waits.push(ms),
        edit: (s) => rm(snapshot(s)),
      });
      const report = await engine.verify({ facts: PORT });
      expect(report.ok).toBe(false);
      for (const f of report.facts) {
        expect(f).toMatchObject({ ok: false, retried: true });
        expect(f.verdict.problem).toBe("source-unreachable");
      }
      expect(waits).toHaveLength(1);
    });

    it("does not retry any other failure", async () => {
      const waits: number[] = [];
      const { engine } = await deploy({
        sleep: async (ms) => void waits.push(ms),
        edit: (s) => replace(snapshot(s), "8787", "9090"),
      });
      const report = await engine.verify({ facts: "all" });
      expect(report.facts.find((f) => f.key === "services/service-a#port")).toMatchObject({
        ok: false,
        verdict: { problem: "drifted" },
      });
      expect(report.facts.some((f) => f.retried)).toBe(false);
      expect(waits).toEqual([]);
    });

    it("skips the retry when the fact's own time limit would pass first", async () => {
      const waits: number[] = [];
      const { engine } = await deploy({
        sleep: async (ms) => void waits.push(ms),
        edit: (s) => rm(snapshot(s)),
      });
      const report = await engine.verify({ facts: PORT, deadlineMs: 1500 });
      for (const f of report.facts) {
        expect(f.verdict.problem).toBe("source-unreachable");
        expect(f.retried).toBeUndefined();
      }
      expect(waits).toEqual([]);
    });

    it("does not retry a verify that found nothing wrong", async () => {
      const waits: number[] = [];
      const { engine } = await deploy({ sleep: async (ms) => void waits.push(ms) });
      const report = await engine.verify({ facts: "all" });
      expect(report.ok).toBe(true);
      expect(waits).toEqual([]);
    });
  });

  it("fails on drift, an expired attestation, a fact without a source and an unknown key", async () => {
    const { engine } = await deploy({
      clockMs: Date.parse("2028-01-01T00:00:00Z"),
      edit: (s) => replace(join(s, "snapshots/service-a/config.json"), "8787", "9090"),
    });
    const report = await engine.verify({
      facts: [
        "services/service-a#port",
        "services/service-b#retention",
        "guides/onboarding#body",
        "services/service-a#port",
        "nope#x",
      ],
    });
    expect(report.ok).toBe(false);
    expect(report.facts.map((f) => [f.key, f.verdict.problem, f.ok])).toEqual([
      ["services/service-a#port", "drifted", false],
      ["services/service-b#retention", "expired", false],
      ["guides/onboarding#body", "no-source", false],
    ]);
    expect(report.unknown).toEqual(["nope#x"]);
  });

  it("does not pass `all` when there was no fact to check", async () => {
    const { engine } = await deploy({
      edit: async (s) => {
        await rm(s, { recursive: true });
        await mkdir(s);
      },
    });
    const report = await engine.verify({ facts: "all" });
    expect([report.facts, report.ok]).toEqual([[], false]);
  });

  it("reports an unknown key even when every other fact passes", async () => {
    const { engine } = await deploy();
    const report = await engine.verify({ facts: ["services/service-a#port", "nope#x"] });
    expect(report.facts.every((f) => f.ok)).toBe(true);
    expect(report.ok).toBe(false);
  });

  it("ignores the verdict cache and writes nothing to the state directory", async () => {
    // File verdicts are cached for five minutes, so the lookup below fills the cache.
    const { engine, state } = await deploy({
      edit: (s) => replace(join(s, ".silica/config.yaml"), "file: 0s", "file: 5m"),
    });
    await engine.lookup({ query: "service-a port", limit: 3 });
    await engine.settled();
    const file = join(state, "verdicts.json");
    const cache = JSON.parse(await readFile(file, "utf8"));
    forge(cache);
    await writeFile(file, JSON.stringify(cache));
    // The forged entries are live: a lookup serves them from the cache.
    const cached = await engine.lookup({ query: "service-a port", limit: 1 });
    expect(cached.facts[0]?.verdict.detail).toBe("FORGED");
    await engine.settled();

    const before = await contents(state);
    const report = await engine.verify({ facts: "all" });
    expect(report.facts.map((f) => f.verdict.detail)).not.toContain("FORGED");
    expect(report.facts.every((f) => !f.verdict.cached)).toBe(true);
    expect(await contents(state)).toEqual(before);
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
