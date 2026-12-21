import { access, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CrossLookupResult, LookupError, type LookupResult } from "@castellotti/core";
import { OkfStore } from "@castellotti/store-okf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIRECTORY_REFRESH_MS,
  Engine,
  type EngineOptions,
  isHttpsRemote,
  loadDeploymentConfig,
} from "../src/index.ts";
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
  vi.restoreAllMocks();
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
  directories?: Array<{ remote: string; branch?: string; autoClone?: boolean }>;
  options?: Partial<EngineOptions>;
}

/** Starts an engine over a deployment file written from `setup`; local remotes allowed. */
async function start(setup: Setup): Promise<Engine> {
  const lines = ["stores:", ...(setup.stores ?? []).map((s) => `  - ${s}`)];
  if ((setup.stores ?? []).length === 0) lines[0] = "stores: []";
  lines.push(setup.directories?.length ? "directories:" : "directories: []");
  for (const d of setup.directories ?? []) {
    const branch = d.branch ? `, branch: ${d.branch}` : "";
    lines.push(`  - { remote: ${q(d.remote)}${branch}, autoClone: ${d.autoClone ?? false} }`);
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

  it("runs several searches with one read of each store, labelling each store's searches", async () => {
    const engine = await twoStores();
    const reads = vi.spyOn(OkfStore.prototype, "snapshot");
    try {
      const result = await engine.lookupAny({ queries: ["port", "zebra migration"] });
      expect(isCross(result)).toBe(true);
      const cross = result as CrossLookupResult;
      expect(reads).toHaveBeenCalledTimes(2);
      expect(cross.queries?.map((s) => [s.store, s.query])).toEqual([
        ["extra", "port"],
        ["extra", "zebra migration"],
        ["main", "port"],
        ["main", "zebra migration"],
      ]);
      const zebra = cross.queries?.filter((s) => s.query === "zebra migration");
      expect(zebra?.every((s) => s.gapId !== undefined && s.keys.length === 0)).toBe(true);
      expect(cross.facts.some((f) => f.store === "main")).toBe(true);
      // Each gap a search reported is recorded in its store, once.
      await engine.settled();
      const recorded = (await engine.state.listGaps()).map((g) => `${g.store} ${g.id}`).sort();
      const reported = (cross.queries ?? []).flatMap((s) =>
        s.gapId === undefined ? [] : [`${s.store} ${s.gapId}`],
      );
      expect(recorded).toEqual(reported.sort());
    } finally {
      reads.mockRestore();
    }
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

describe("directories: rules that guard against a hostile or changing directory", () => {
  const entry = (remote: string, extra: Partial<ListingSpec> = {}): ListingSpec[] => [
    { id: "service-c-ops", remote, title: "Service C operations", tags: ["service-c"], ...extra },
  ];

  it("takes only https remotes without credentials, a host and a path, in any case", () => {
    for (const ok of ["https://example.com/a.git", "HTTPS://EXAMPLE.COM/a/b"]) {
      expect(isHttpsRemote(ok)).toBe(true);
    }
    for (const bad of [
      "http://example.com/a.git",
      "ssh://example.com/a.git",
      "git@example.com:a/b.git",
      "file:///srv/a.git",
      "/srv/a.git",
      "https://user@example.com/a.git",
      "https://user:pw@example.com/a.git",
      "https:///a.git",
      "https://example.com",
      "https://exa mple.com/a.git",
      " https://example.com/a.git",
    ]) {
      expect(isHttpsRemote(bad), bad).toBe(false);
    }
  });

  it("is a clash, not the same store, when only the branch differs", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C port 9000."));
    const directory = await repoWith(
      root,
      "directory",
      directoryStore(entry(ops.remote, { branch: "main" })),
    );
    const engine = await start({
      stores: [`{ id: service-c-ops, remote: ${q(ops.remote)} }`],
      directories: [{ remote: directory.remote }],
    });
    expect(engine.clashes()).toMatchObject([{ id: "service-c-ops" }]);
    expect(engine.listed()).toEqual([]);
  });

  it("does not serve a store a directory lists before its first clone is done", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C port 9000."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const engine = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    const more = await repoWith(root, "more", noteStore("More", "Service D port 9100."));
    await writeFiles(
      directory.work,
      directoryStore([...entry(ops.remote), { id: "service-d", remote: more.remote }]),
    );
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "more");
    git(directory.work, "push", "-q", directory.remote, "main");
    let done = false;
    const refreshing = engine.refresh().finally(() => {
      done = true;
    });
    const seen: string[] = [];
    while (!done) {
      const d = engine.stores().find((s) => s.id === "service-d");
      if (d && seen.at(-1) !== d.state) seen.push(d.state);
      await new Promise((r) => setTimeout(r, 0));
    }
    await refreshing;
    expect(seen[0]).toBe("unreachable");
    expect(engine.stores().find((s) => s.id === "service-d")?.state).toBe("available");
  });

  it("reports a store of a directory whose clone fails as unreachable", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C port 9000."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const engine = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    await rm(ops.remote, { recursive: true, force: true });
    await rm(join(root, "state", "stores", "service-c-ops"), { recursive: true, force: true });
    await engine.refresh("service-c-ops");
    expect(engine.stores()[0]).toMatchObject({ state: "unreachable" });
    expect(engine.stores()[0]?.refreshError).toBeTruthy();
  });

  it("stops serving a cloned store its directory no longer lists, and serves it again if it returns", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const engine = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    expect((await engine.lookup({ query: "port" })).facts).toHaveLength(1);
    const push = async (files: Record<string, string>, message: string) => {
      await rm(join(directory.work, "stores"), { recursive: true, force: true });
      await writeFiles(directory.work, files);
      git(directory.work, "add", "-A");
      git(directory.work, "commit", "-q", "--allow-empty", "-m", message);
      git(directory.work, "push", "-q", directory.remote, "main");
      await engine.refresh();
    };
    await push(directoryStore([]), "remove");
    expect(engine.stores()[0]).toMatchObject({ state: "unreachable" });
    expect(engine.stores()[0]?.refreshError).toContain("no longer lists");
    await expect(engine.lookup({ query: "port", store: "service-c-ops" })).rejects.toThrow(
      /unreachable/,
    );
    await push(directoryStore(entry(ops.remote)), "restore");
    expect(engine.stores()[0]).toMatchObject({ state: "available" });
    expect((await engine.lookup({ query: "port" })).facts).toHaveLength(1);
  });

  it("does not keep serving a clone when the directory points the id at another remote", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const other = await repoWith(root, "other", noteStore("Other", "Service C listens on 1."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const first = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    expect(first.stores()[0]).toMatchObject({ state: "available" });
    first.close();
    await rm(join(directory.work, "stores"), { recursive: true, force: true });
    await writeFiles(directory.work, directoryStore(entry(other.remote)));
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "repoint");
    git(directory.work, "push", "-q", directory.remote, "main");
    // A new process, the old clone is still in the state directory.
    const second = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    expect(second.stores()[0]).toMatchObject({ state: "unreachable" });
    expect(second.stores()[0]?.refreshError).toContain("another remote");
    await expect(second.lookup({ query: "port", store: "service-c-ops" })).rejects.toThrow(
      /unreachable/,
    );
  });

  it("follows a directory that repoints an entry while the engine runs", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const other = await repoWith(root, "other", noteStore("Other", "Service C listens on 1."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const engine = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    await rm(join(directory.work, "stores"), { recursive: true, force: true });
    await writeFiles(directory.work, directoryStore(entry(other.remote)));
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "repoint");
    git(directory.work, "push", "-q", directory.remote, "main");
    await engine.refresh();
    expect(engine.stores()[0]).toMatchObject({ state: "unreachable" });
    expect(engine.stores()[0]?.refreshError).toContain("another remote or branch");
  });

  it("keeps serving a cloned store while its directory cannot be read", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const directory = await repoWith(root, "directory", directoryStore(entry(ops.remote)));
    const engine = await start({ directories: [{ remote: directory.remote, autoClone: true }] });
    await rm(directory.remote, { recursive: true, force: true });
    await rm(join(root, "state", "directories"), { recursive: true, force: true });
    await engine.refresh();
    expect(engine.directories()[0]).toMatchObject({ state: "unreachable" });
    expect(engine.stores()[0]).toMatchObject({ state: "available" });
    expect((await engine.lookup({ query: "port" })).facts).toHaveLength(1);
  });

  it("forgets what a directory listed when it can no longer be read", async () => {
    const { directory } = await twoListedIn(root);
    const engine = await start({ directories: [{ remote: directory.remote }] });
    expect(engine.listed()).toHaveLength(2);
    await rm(directory.remote, { recursive: true, force: true });
    await rm(join(root, "state", "directories"), { recursive: true, force: true });
    await engine.refresh();
    expect(engine.directories()[0]).toMatchObject({ state: "unreachable", entries: 0 });
    expect(engine.directories()[0]?.problem).toBeTruthy();
    expect(engine.listed()).toEqual([]);
  });

  it("refreshes one store without fetching the directories", async () => {
    const { directory } = await twoListedIn(root);
    const main = await fixtureStore();
    const engine = await start({ stores: [main], directories: [{ remote: directory.remote }] });
    await writeFiles(
      directory.work,
      directoryStore([{ id: "service-d", remote: "https://example.com/d.git" }]),
    );
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "add");
    git(directory.work, "push", "-q", directory.remote, "main");
    await engine.refresh("main");
    expect(engine.listed().map((l) => l.id)).not.toContain("service-d");
    await engine.refresh();
    expect(engine.listed().map((l) => l.id)).toContain("service-d");
  });

  it("keeps the clones of one remote on two branches apart", async () => {
    const directory = await repoWith(
      root,
      "directory",
      directoryStore([{ id: "service-a-ops", remote: "https://example.com/a.git" }]),
    );
    git(directory.work, "checkout", "-q", "-b", "alt");
    await rm(join(directory.work, "stores"), { recursive: true, force: true });
    await writeFiles(
      directory.work,
      directoryStore([{ id: "service-b-ops", remote: "https://example.com/b.git" }]),
    );
    git(directory.work, "add", "-A");
    git(directory.work, "commit", "-q", "-m", "alt");
    git(directory.work, "push", "-q", directory.remote, "alt");
    const engine = await start({
      directories: [{ remote: directory.remote }, { remote: directory.remote, branch: "alt" }],
    });
    expect(engine.listed().map((l) => l.id)).toEqual(["service-a-ops", "service-b-ops"]);
  });

  it("clones what a directory lists over https only", async () => {
    // A local path is allowed by the test settings but not once httpsOnly is on.
    const { ensureClone } = await import("../src/clone.ts");
    const repo = await repoWith(root, "ops", noteStore("Ops", "x"));
    await mkdir(join(root, "clones"), { recursive: true });
    await expect(
      ensureClone(join(root, "clones", "a"), repo.remote, undefined, { httpsOnly: true }),
    ).rejects.toThrow(/not allowed|protocol/i);
    await ensureClone(join(root, "clones", "b"), repo.remote, undefined);
    await expect(access(join(root, "clones", "b", ".git"))).resolves.toBeUndefined();
  });

  it("searches the other stores when one cannot be read, and says which was skipped", async () => {
    await mkdir(join(root, "broken"), { recursive: true });
    const engine = await start({
      stores: [await fixtureStore(), `{ id: broken, path: ${q(join(root, "broken"))} }`],
    });
    expect(engine.stores().map((s) => s.state)).toEqual(["available", "available"]);
    failToRead("broken");
    const result = await engine.lookupAny({ query: "service-a port" });
    expect(isCross(result)).toBe(true);
    const cross = result as CrossLookupResult;
    expect(cross.facts.length).toBeGreaterThan(0);
    expect(cross.skipped).toMatchObject([{ id: "broken" }]);
    expect(cross.summary).toContain("Not searched: broken");
  });

  it("fails when no searched store can be read", async () => {
    for (const id of ["broken-a", "broken-b"]) await mkdir(join(root, id), { recursive: true });
    const engine = await start({
      stores: [
        `{ id: broken-a, path: ${q(join(root, "broken-a"))} }`,
        `{ id: broken-b, path: ${q(join(root, "broken-b"))} }`,
      ],
    });
    failToRead("broken-a", "broken-b");
    await expect(engine.lookupAny({ query: "port" })).rejects.toThrow();
  });

  /** Directory snapshots whose entries throw when their title is read, until `heal()`. */
  function poisonListings(): () => void {
    const original = OkfStore.prototype.snapshot;
    let poisoned = true;
    vi.spyOn(OkfStore.prototype, "snapshot").mockImplementation(async function (this: OkfStore) {
      const snapshot = await original.call(this);
      if (!poisoned) return snapshot;
      return {
        ...snapshot,
        listings: () =>
          snapshot.listings().map((l) =>
            Object.defineProperty({ ...l }, "title", {
              get() {
                throw new Error("unexpected entry");
              },
            }),
          ),
      };
    });
    return () => {
      poisoned = false;
    };
  }

  it("works out the listed stores again after a failed pass", async () => {
    const { directory } = await twoListedIn(root);
    const engine = await start({ directories: [{ remote: directory.remote }] });
    expect(engine.listed()).toHaveLength(2);
    const heal = poisonListings();
    await expect(engine.refresh()).rejects.toThrow("unexpected entry");
    heal();
    await engine.refresh();
    expect(engine.listed()).toHaveLength(2);
  });

  it("survives a failed pass in its refresh timer", async () => {
    const { directory } = await twoListedIn(root);
    vi.useFakeTimers({ toFake: ["setInterval"] });
    try {
      const engine = await start({ directories: [{ remote: directory.remote }] });
      poisonListings();
      await vi.advanceTimersByTimeAsync(DIRECTORY_REFRESH_MS);
      await new Promise((r) => setTimeout(r, 500)); // the real git fetch behind the timer
      expect(engine.directories()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats an empty store name as none: the default applies and hints are given", async () => {
    const { directory } = await twoListedIn(root);
    const engine = await start({
      stores: [await fixtureStore()],
      directories: [{ remote: directory.remote }],
    });
    for (const named of [
      await engine.lookupAny({ query: "handbook", store: "" }),
      await engine.lookup({ query: "handbook", store: "" }),
    ]) {
      expect((named as LookupResult).store).toBe("main");
      expect((named as LookupResult).listed?.map((l) => l.id)).toEqual(["team-x-handbook"]);
    }
  });
});

/** Makes reading these stores fail, as an I/O error would. */
function failToRead(...ids: string[]): void {
  const original = OkfStore.prototype.snapshot;
  vi.spyOn(OkfStore.prototype, "snapshot").mockImplementation(function (this: OkfStore) {
    if (ids.includes(this.id)) return Promise.reject(new Error("disk on fire"));
    return original.call(this);
  });
}

async function twoListedIn(dir: string) {
  const ops = await repoWith(dir, "ops", noteStore("Ops", "Service C listens on port 9000."));
  const handbook = await repoWith(dir, "hb", noteStore("Handbook", "Team X onboarding."));
  const directory = await repoWith(
    dir,
    "directory",
    directoryStore([
      {
        id: "service-c-ops",
        remote: ops.remote,
        title: "Service C operations",
        description: "Ports and limits of service C.",
        tags: ["service-c"],
      },
      { id: "team-x-handbook", remote: handbook.remote, title: "Team X handbook" },
    ]),
  );
  return { ops, handbook, directory };
}
