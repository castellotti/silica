import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding, ResearchBrief, Researcher } from "@castellotti/core";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, loadDeploymentConfig, MAX_GAP_ATTEMPTS } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");
const OWNER = "services/service-b#owner";
const QUERY = "service-b owner";

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function replace(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(path, text.replace(from, to));
}

/** An adapter that answers with what the test says and remembers what it was asked. */
function fake(answer: (brief: ResearchBrief) => unknown): Researcher & { briefs: ResearchBrief[] } {
  const briefs: ResearchBrief[] = [];
  return {
    briefs,
    async research(brief) {
      briefs.push(brief);
      return (await answer(brief)) as Finding[];
    },
  };
}

const OWNER_SOURCE = { kind: "file", path: "snapshots/service-b/owner.markdown" };
const ownerFinding = { value: "team-x", source: OWNER_SOURCE };

async function deploy(
  researcher: Researcher | undefined,
  options: { inline?: boolean; writes?: boolean } = {},
): Promise<{ engine: Engine; store: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-research-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  const config = join(store, ".silica/config.yaml");
  if (options.writes !== false) await replace(config, "mode: disabled", "mode: recipe");
  if (options.inline)
    await replace(config, "research: { inline: false }", "research: { inline: true }");
  await writeFile(join(store, "snapshots/service-b/owner.markdown"), "# Owner\n\nOwner: team-x\n");
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
    ...(researcher ? { researcher } : {}),
  });
  engines.push(engine);
  return { engine, store };
}

async function gapOf(engine: Engine) {
  await engine.settled();
  const [gap] = await engine.state.listGaps();
  return gap;
}

describe("research run", () => {
  it("turns a gap into a store change, only through the gate", async () => {
    const adapter = fake(() => [ownerFinding]);
    const { engine, store } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({});
    expect(report.gaps).toHaveLength(1);
    const [result] = report.gaps;
    expect(result?.results[0]).toMatchObject({ outcome: "accepted", key: OWNER });
    expect(result?.results[0]?.storeUpdate?.status).toBe("recipe");
    expect(JSON.stringify(result?.results[0]?.storeUpdate?.recipe)).toContain("team-x");
    // The gate, not the adapter, decided: the recipe was derived from the fetched source, and the
    // working tree of the store is untouched.
    expect(await readFile(join(store, "services/service-b.md"), "utf8")).toContain("_Not found._");
    expect((await gapOf(engine))?.status).toBe("in-progress");
    // The brief carries the gap, what is near it, and what may be cited.
    const [brief] = adapter.briefs;
    expect(brief).toMatchObject({ store: "main", concept: "services/service-b", key: OWNER });
    expect(brief?.terms).toEqual(expect.arrayContaining(["servic", "owner"]));
    expect(brief?.nearby).toContain("service-b");
    expect(brief?.allowedSources.length).toBeGreaterThan(0);
    expect(brief?.findingsSchema).toMatchObject({ required: ["findings"] });
  });

  it("leaves the gap open and writes nothing when a finding fails the gate", async () => {
    const adapter = fake(() => [{ value: "Owner: team-zzz", source: OWNER_SOURCE }]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({});
    expect(report.gaps[0]).toMatchObject({ status: "open", findings: 1 });
    expect(report.gaps[0]?.results[0]).toMatchObject({
      outcome: "rejected",
      reason: "not-in-source",
    });
    expect(report.gaps[0]?.results[0]?.storeUpdate).toBeUndefined();
    expect(await gapOf(engine)).toMatchObject({ status: "open", attempts: 1 });
  });

  it("gives up on a gap after the attempts it is allowed", async () => {
    const { engine } = await deploy(fake(() => []));
    await engine.lookup({ query: QUERY, limit: 1 });
    for (let i = 1; i < MAX_GAP_ATTEMPTS; i++) {
      expect((await engine.research({})).gaps[0]?.status).toBe("open");
    }
    const last = await engine.research({});
    expect(last.gaps[0]?.status).toBe("abandoned");
    expect(await engine.research({})).toMatchObject({ gaps: [], remaining: 0 });
    // Asked again, it is open again with a fresh count.
    await engine.lookup({ query: QUERY, limit: 1 });
    expect(await gapOf(engine)).toMatchObject({ status: "open" });
    expect((await gapOf(engine))?.attempts).toBeUndefined();
  });

  it("names the host when the source is not on the allowlist", async () => {
    const adapter = fake(() => [
      { value: "team-x", source: { kind: "http", url: "https://wiki.elsewhere.example/owners" } },
    ]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({});
    expect(report.gaps[0]).toMatchObject({
      status: "needs-allowlist",
      host: "wiki.elsewhere.example",
    });
    expect(report.gaps[0]?.results[0]).toMatchObject({ reason: "source-not-allowed" });
    expect(await gapOf(engine)).toMatchObject({
      status: "needs-allowlist",
      host: "wiki.elsewhere.example",
    });
    // It is not researched again until a person acts.
    expect((await engine.research({})).gaps).toEqual([]);
    expect(adapter.briefs).toHaveLength(1);
  });

  it("counts an adapter that fails or answers badly as an attempt, without writing", async () => {
    for (const answer of [
      () => {
        throw new Error("the harness exited with status 1");
      },
      () => [{ value: 42, source: OWNER_SOURCE }],
      () => ({ nothing: true }),
      () => [{ value: "x", source: { kind: "attested" } }],
    ]) {
      const { engine } = await deploy(fake(answer));
      await engine.lookup({ query: QUERY, limit: 1 });
      const report = await engine.research({});
      expect(report.gaps[0]).toMatchObject({ status: "open", findings: 0, results: [] });
      expect(await gapOf(engine)).toMatchObject({ status: "open", attempts: 1 });
      await engine.settled();
      engine.close();
      engines.length = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips a gap that names nothing to correct, and a store that cannot be written", async () => {
    const adapter = fake(() => [ownerFinding]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: "quokka migrations" });
    expect((await engine.research({})).gaps).toEqual([]);
    expect(adapter.briefs).toEqual([]);

    const off = fake(() => [ownerFinding]);
    const second = await deploy(off, { writes: false });
    await second.engine.lookup({ query: QUERY, limit: 1 });
    const report = await second.engine.research({});
    expect(report.gaps).toEqual([]);
    expect(report.note).toMatch(/cannot be written/);
    expect(off.briefs).toEqual([]);
  });

  it("stops at the limit and says how many are left", async () => {
    const adapter = fake(() => []);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    await engine.lookup({ query: "service-b owner contact", limit: 1 });
    await engine.settled();
    const report = await engine.research({ limit: 1 });
    expect(report.gaps).toHaveLength(1);
    expect(report.remaining).toBe(1);
  });

  it("refuses to run without an adapter", async () => {
    const { engine } = await deploy(undefined);
    expect(engine.canResearch).toBe(false);
    await expect(engine.research({})).rejects.toThrow(/No research adapter/);
  });
});

describe("inline research", () => {
  it("adds what the gate accepts to the answer", async () => {
    const adapter = fake(() => [ownerFinding]);
    const { engine } = await deploy(adapter, { inline: true });
    const result = await engine.lookup({ query: QUERY, limit: 1 });
    expect(result.research).toBeUndefined();
    expect(result.facts.map((f) => f.key)).toContain(OWNER);
    const added = result.facts.find((f) => f.key === OWNER);
    expect(added).toMatchObject({ value: "team-x" });
    expect(added?.verdict).toMatchObject({ verified: true });
    expect(added?.storeUpdate?.status).toBe("recipe");
    expect(result.coverage).toBe("partial");
    expect(result.summary).toContain("team-x");
  });

  it("falls back to the directive when the gate takes nothing", async () => {
    const adapter = fake(() => [{ value: "Owner: team-zzz", source: OWNER_SOURCE }]);
    const { engine } = await deploy(adapter, { inline: true });
    const result = await engine.lookup({ query: QUERY, limit: 1 });
    expect(result.facts.map((f) => f.key)).not.toContain(OWNER);
    expect(result.research).toMatchObject({ needed: true });
    expect(adapter.briefs).toHaveLength(1);
  });

  it("is not run when the store turns it off, or cannot be written", async () => {
    const off = fake(() => [ownerFinding]);
    const a = await deploy(off, { inline: false });
    expect((await a.engine.lookup({ query: QUERY, limit: 1 })).research).toMatchObject({
      needed: true,
    });
    expect(off.briefs).toEqual([]);

    const ro = fake(() => [ownerFinding]);
    const b = await deploy(ro, { inline: true, writes: false });
    expect((await b.engine.lookup({ query: QUERY, limit: 1 })).research).toMatchObject({
      needed: true,
    });
    expect(ro.briefs).toEqual([]);
  });

  it("does not wait for an adapter past the lookup's deadline", async () => {
    const slow = fake(() => new Promise(() => undefined));
    const { engine } = await deploy(slow, { inline: true });
    const started = Date.now();
    const result = await engine.lookup({ query: QUERY }, 50);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.research).toMatchObject({ needed: true });
  });

  it("runs no gap for a limit of zero", async () => {
    const adapter = fake(() => [ownerFinding]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({ limit: 0 });
    expect(report.gaps).toHaveLength(0);
    expect(adapter.briefs).toHaveLength(0);
    expect((await gapOf(engine))?.status).toBe("open");
  });

  it("does not ask for an allowlist change when another finding was refused on its merits", async () => {
    const adapter = fake(() => [
      { value: "x", source: { kind: "url", url: "https://nowhere.invalid/page" } },
      { value: "Owner: team-zzz", source: OWNER_SOURCE },
    ]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({});
    expect(report.gaps[0]?.status).not.toBe("needs-allowlist");
  });

  it("runs no gap for a limit of zero", async () => {
    const adapter = fake(() => [ownerFinding]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({ limit: 0 });
    expect(report.gaps).toHaveLength(0);
    expect(adapter.briefs).toHaveLength(0);
    expect((await gapOf(engine))?.status).toBe("open");
  });

  it("does not ask for an allowlist change when another finding was refused on its merits", async () => {
    const adapter = fake(() => [
      { value: "x", source: { kind: "url", url: "https://nowhere.invalid/page" } },
      { value: "Owner: team-zzz", source: OWNER_SOURCE },
    ]);
    const { engine } = await deploy(adapter);
    await engine.lookup({ query: QUERY, limit: 1 });
    const report = await engine.research({});
    expect(report.gaps[0]?.status).not.toBe("needs-allowlist");
  });
});
