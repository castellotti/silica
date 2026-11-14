import { access, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CrossLookupResult, LookupError, type LookupResult } from "@silica/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine, type EngineOptions, loadDeploymentConfig } from "../src/index.ts";
import {
  directoryStore,
  FIXTURE,
  git,
  type ListingSpec,
  noteStore,
  type Repo,
  repoWith,
  writeFiles,
} from "./repos.ts";

const NOW = Date.parse("2026-11-12T12:00:00Z");

let root: string;
const engines: Engine[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-dir-"));
});

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  await rm(root, { recursive: true, force: true });
});

const q = (s: string) => JSON.stringify(s);

interface Setup {
  /** `stores:` lines, e.g. `{ id: main, path: store }`. */
  stores?: string[];
  directories?: Array<{ remote: string; autoClone?: boolean }>;
  options?: Partial<EngineOptions>;
}

/** Starts an engine over a deployment file written from `setup`; local remotes allowed. */
async function start(setup: Setup): Promise<Engine> {
  const lines = ["stores:", ...(setup.stores ?? []).map((s) => `  - ${s}`)];
  if ((setup.stores ?? []).length === 0) lines[0] = "stores: []";
  lines.push(setup.directories?.length ? "directories:" : "directories: []");
  for (const d of setup.directories ?? []) {
    lines.push(`  - { remote: ${q(d.remote)}, autoClone: ${d.autoClone ?? false} }`);
  }
  lines.push("state: state");
  await writeFile(join(root, "silica.config.yaml"), `${lines.join("\n")}\n`);
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    allowLocalRemotes: true,
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
    ...setup.options,
  });
  engines.push(engine);
  return engine;
}

async function fixtureStore(): Promise<string> {
  await cp(FIXTURE, join(root, "store"), { recursive: true });
  return "{ id: main, path: store }";
}

const isCross = (r: LookupResult | CrossLookupResult): r is CrossLookupResult => "stores" in r;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const stateStores = (id: string) => join(root, "state", "stores", id);

describe("directories", () => {
  async function twoListed(extra: Partial<ListingSpec> = {}) {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const handbook = await repoWith(root, "hb", noteStore("Handbook", "Team X onboarding."));
    const directory = await repoWith(
      root,
      "directory",
      directoryStore([
        {
          id: "service-c-ops",
          remote: ops.remote,
          title: "Service C operations",
          description: "Ports and limits of service C.",
          tags: ["service-c"],
          ...extra,
        },
        {
          id: "team-x-handbook",
          remote: handbook.remote,
          title: "Team X handbook",
          tags: ["onboarding"],
          audience: "restricted",
          access: "membership of team-x",
        },
      ]),
    );
    return { ops, handbook, directory };
  }

  it("lists the stores of a directory without cloning or serving them", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote }],
    });
    expect(engine.directories()).toMatchObject([
      { remote: directory.remote, state: "available", entries: 2, autoClone: false },
    ]);
    expect(engine.listed().map((l) => `${l.id} ${l.state}`)).toEqual([
      "service-c-ops listed",
      "team-x-handbook listed",
    ]);
    expect(engine.stores().map((s) => s.id)).toEqual(["main"]);
    expect(await exists(stateStores("service-c-ops"))).toBe(false);
    expect(await exists(stateStores("team-x-handbook"))).toBe(false);
  });

  it("serves none of a listed store's content, even when it is asked for by name", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote }],
    });
    const error = await engine
      .lookup({ query: "port", store: "team-x-handbook" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LookupError);
    expect((error as Error).message).toContain("listed in a directory but is not available here");
    expect((error as Error).message).toContain("membership of team-x");
    const result = await engine.lookup({ query: "onboarding" });
    expect(result.facts.map((f) => f.key)).not.toContain("notes/note#body");
  });

  it("names a matching listed store when the available ones have no fact", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote }],
    });
    const result = await engine.lookup({ query: "handbook" });
    expect(result.facts).toEqual([]);
    expect(result.listed).toMatchObject([
      { id: "team-x-handbook", access: "membership of team-x", audience: "restricted" },
    ]);
    expect(result.summary).toContain("team-x-handbook: Team X handbook (restricted)");
    expect(result.summary).toContain("access: membership of team-x");
    // The hint names the entry only: nothing of the store's own files.
    expect(JSON.stringify(result)).not.toContain("Team X onboarding.");
  });

  it("gives no hint when an available store answered, or when a store is named", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote }],
    });
    expect((await engine.lookup({ query: "service-a port" })).listed).toBeUndefined();
    const named = await engine.lookup({ query: "handbook", store: "main" });
    expect(named.listed).toBeUndefined();
    expect(named.summary).not.toContain("team-x-handbook");
  });

  it("clones listed stores only when the directory has autoClone", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote, autoClone: true }],
    });
    expect(engine.listed()).toEqual([]);
    expect(engine.stores().map((s) => `${s.id} ${s.state} ${s.origin}`)).toEqual([
      "main available configured",
      "service-c-ops available directory",
      "team-x-handbook available directory",
    ]);
    expect(await exists(join(stateStores("service-c-ops"), ".git"))).toBe(true);
  });

  it("refuses to clone a non-https remote listed by a directory", async () => {
    const { directory } = await twoListed();
    const engine = await start({
      directories: [{ remote: directory.remote, autoClone: true }],
      options: { allowLocalRemotes: false },
    });
    const stores = engine.stores();
    expect(stores.map((s) => `${s.id} ${s.state}`)).toEqual([
      "service-c-ops unreachable",
      "team-x-handbook unreachable",
    ]);
    expect(stores[0]?.refreshError).toContain("not an https URL");
    expect(await exists(stateStores("service-c-ops"))).toBe(false);
    const error = await engine
      .lookup({ query: "port", store: "service-c-ops" })
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain("unreachable");
  });

  it("reports a listed repository this instance cannot read, and serves none of it", async () => {
    const directory = await repoWith(
      root,
      "directory",
      directoryStore([{ id: "private-x", remote: join(root, "missing.git"), access: "a token" }]),
    );
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote, autoClone: true }],
    });
    const [, entry] = engine.stores();
    expect(entry).toMatchObject({ id: "private-x", state: "unreachable", origin: "directory" });
    expect(entry?.refreshError).toBeTruthy();
    const all = await engine.lookupAny({ query: "service-a port" });
    expect(isCross(all)).toBe(false);
    expect((all as LookupResult).store).toBe("main");
    const error = await engine.lookup({ query: "x", store: "private-x" }).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^Store private-x is unreachable: /);
  });

  it("reports a directory that cannot be read, and still starts", async () => {
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: join(root, "no-such-directory.git") }],
    });
    expect(engine.directories()).toMatchObject([{ state: "unreachable", entries: 0 }]);
    expect(engine.directories()[0]?.problem).toBeTruthy();
    expect(engine.listed()).toEqual([]);
    expect((await engine.lookup({ query: "service-a port", limit: 3 })).coverage).toBe("covered");
  });

  it("reports a repository that is not a directory and lists nothing from it", async () => {
    const notDirectory = await repoWith(root, "plain", noteStore("Plain", "text"));
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: notDirectory.remote }],
    });
    expect(engine.directories()[0]).toMatchObject({ state: "available", entries: 0 });
    expect(engine.directories()[0]?.problem).toContain("not a directory");
  });

  it("lets a store configured here win over a directory entry with the same id, and says so", async () => {
    const { directory } = await twoListed();
    await writeFiles(join(root, "local"), noteStore("Mine", "Mine."));
    const engine = await start({
      stores: ["{ id: service-c-ops, path: local }"],
      directories: [{ remote: directory.remote }],
    });
    expect(engine.stores()).toMatchObject([
      { id: "service-c-ops", origin: "configured", state: "available" },
    ]);
    expect(engine.listed().map((l) => l.id)).toEqual(["team-x-handbook"]);
    expect(engine.clashes()).toEqual([
      {
        id: "service-c-ops",
        directory: directory.remote,
        message: expect.stringContaining("configured here is used"),
      },
    ]);
  });

  it("is no clash when the configured store is the very store the directory lists", async () => {
    const { directory, ops } = await twoListed();
    const engine = await start({
      stores: [`{ id: service-c-ops, remote: ${q(ops.remote)} }`],
      directories: [{ remote: directory.remote }],
    });
    expect(engine.clashes()).toEqual([]);
    expect(engine.listed().map((l) => l.id)).toEqual(["team-x-handbook"]);
  });

  it("lets the first directory win when two list the same id", async () => {
    const { directory } = await twoListed();
    const other = await repoWith(
      root,
      "directory2",
      directoryStore([{ id: "service-c-ops", remote: join(root, "elsewhere.git") }]),
    );
    const engine = await start({
      directories: [{ remote: directory.remote }, { remote: other.remote }],
    });
    expect(engine.listed().filter((l) => l.id === "service-c-ops")).toMatchObject([
      { directory: directory.remote },
    ]);
    expect(engine.clashes()).toMatchObject([
      { id: "service-c-ops", directory: other.remote, message: expect.stringContaining("already") },
    ]);
  });

  it("picks up new entries when refreshed", async () => {
    const { directory } = await twoListed();
    const engine = await start({ directories: [{ remote: directory.remote }] });
    expect(engine.listed()).toHaveLength(2);
    await writeFiles(
      directory.work,
      directoryStore([{ id: "service-d", remote: join(root, "d.git"), title: "Service D" }]),
    );
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "add service-d");
    git(directory.work, "push", "-q", directory.remote, "main");
    await engine.refresh();
    expect(engine.listed().map((l) => l.id)).toEqual([
      "service-c-ops",
      "service-d",
      "team-x-handbook",
    ]);
    expect(engine.directories()[0]?.entries).toBe(3);
  });
});

describe("which stores a call is about", () => {
  let extraRepo: Repo | undefined;
  beforeEach(() => {
    extraRepo = undefined;
  });

  async function twoStores(options: Partial<EngineOptions> = {}) {
    extraRepo ??= await repoWith(root, "extra", noteStore("Port notes", "Service C port is 9000."));
    const extra = extraRepo;
    return start({
      stores: [await fixtureStore(), `{ id: extra, remote: ${q(extra.remote)} }`],
      options,
    });
  }

  it("searches every available store when no store is named and there is no default", async () => {
    const engine = await twoStores();
    const result = await engine.lookupAny({ query: "port" });
    expect(isCross(result)).toBe(true);
    const cross = result as CrossLookupResult;
    expect(cross.stores.map((s) => s.id)).toEqual(["extra", "main"]);
    expect(new Set(cross.facts.map((f) => f.store))).toEqual(new Set(["extra", "main"]));
    expect(cross.summary).toContain('Silica store "extra"');
    expect(cross.summary).toContain('Silica store "main"');
  });

  it("refuses a single-store call that is ambiguous", async () => {
    const engine = await twoStores();
    await expect(engine.lookup({ query: "port" })).rejects.toThrow(/Several stores are available/);
    await expect(engine.check()).rejects.toThrow(/name one with --store/);
    await expect(engine.verify({ facts: "all" })).rejects.toThrow(/name one with --store/);
  });

  it("follows the default: SILICA_STORE, then the project, then the active store", async () => {
    const env = await twoStores({ defaults: { env: "extra", project: ["main"], active: "main" } });
    expect((await env.lookup({ query: "port" })).store).toBe("extra");
    const project = await twoStores({ defaults: { project: ["main"], active: "extra" } });
    expect((await project.lookup({ query: "port" })).store).toBe("main");
    const active = await twoStores({ defaults: { active: "extra" } });
    expect((await active.lookup({ query: "port" })).store).toBe("extra");
  });

  it("lets an explicit store beat every default", async () => {
    const engine = await twoStores({ defaults: { env: "extra", project: ["extra"] } });
    expect((await engine.lookup({ query: "port", store: "main" })).store).toBe("main");
  });

  it("searches only the project's stores when it names several", async () => {
    const third = await repoWith(root, "third", noteStore("Third", "Third port is 1."));
    const extra = await repoWith(root, "extra", noteStore("Port notes", "Port is 9000."));
    const engine = await start({
      stores: [
        await fixtureStore(),
        `{ id: extra, remote: ${q(extra.remote)} }`,
        `{ id: third, remote: ${q(third.remote)} }`,
      ],
      options: { defaults: { project: ["extra", "third"] } },
    });
    const result = (await engine.lookupAny({ query: "port" })) as CrossLookupResult;
    expect(result.stores.map((s) => s.id)).toEqual(["extra", "third"]);
  });

  it("an unknown default is an error naming the store", async () => {
    const engine = await twoStores({ defaults: { project: ["nope"] } });
    await expect(engine.lookup({ query: "port" })).rejects.toThrow("Unknown store: nope.");
  });

  it("records a gap in each store a query found nothing in", async () => {
    const engine = await twoStores();
    const result = await engine.lookupAny({ query: "zebra migration" });
    expect(isCross(result)).toBe(true);
    await engine.settled();
    const gaps = await engine.state.listGaps();
    expect(gaps.map((g) => g.store).sort()).toEqual(["extra", "main"]);
    expect((result as CrossLookupResult).summary.match(/Research needed/g)).toHaveLength(1);
  });

  it("skips an unreachable store in a cross-store search, and reports why when named", async () => {
    const engine = await start({
      stores: [
        await fixtureStore(),
        `{ id: gone, remote: ${q(join(root, "gone.git"))} }`,
        `{ id: nowhere, path: ${q(join(root, "nowhere"))} }`,
      ],
    });
    expect(engine.stores().map((s) => `${s.id} ${s.state}`)).toEqual([
      "main available",
      "gone unreachable",
      "nowhere unreachable",
    ]);
    expect(engine.stores()[2]?.refreshError).toBe("the path does not exist");
    const result = await engine.lookupAny({ query: "service-a port" });
    expect(isCross(result)).toBe(false);
    expect((result as LookupResult).store).toBe("main");
    await expect(engine.lookup({ query: "x", store: "gone" })).rejects.toThrow(
      /Store gone is unreachable: /,
    );
  });

  it("says so when no store is available at all", async () => {
    const engine = await start({ stores: [`{ id: nowhere, path: ${q(join(root, "nowhere"))} }`] });
    await expect(engine.lookupAny({ query: "port", store: undefined as never })).rejects.toThrow(
      /Store nowhere is unreachable/,
    );
  });
});

describe("directory clones", () => {
  it("keeps a clone readable after a failed refresh and reports the error", async () => {
    const extra = await repoWith(root, "extra", noteStore("Port notes", "Port is 9000."));
    const engine = await start({ stores: [`{ id: extra, remote: ${q(extra.remote)} }`] });
    expect(engine.stores()[0]).toMatchObject({
      state: "available",
      lastRefresh: expect.any(String),
    });
    await rm(extra.remote, { recursive: true, force: true });
    await engine.refresh("extra");
    const [status] = engine.stores();
    expect(status).toMatchObject({ state: "available" });
    expect(status?.refreshError).toBeTruthy();
    expect((await engine.lookup({ query: "port" })).facts).toHaveLength(1);
  });
});
