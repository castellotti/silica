import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { directoryStore, noteStore, repoWith, writeFiles } from "../../runtime/test/repos.ts";
import { EXIT, main } from "../src/index.ts";
import { fixtureCopy } from "./helpers.ts";

let root: string;
let store: string;
let extra: string;

beforeEach(async () => {
  ({ root, store } = await fixtureCopy("silica-stores-"));
  extra = join(root, "extra");
  await writeFiles(extra, noteStore("Port notes", "Service C port is 9000."));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

const registryFile = () => join(root, "home", "registry.yaml");

/** Runs the command in-process; the registry lives under the test root. */
async function run(
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; allowLocal?: boolean } = {},
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await main(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    env: {
      HOME: root,
      SILICA_HOME: join(root, "home"),
      SILICA_STATE_DIR: join(root, "state"),
      ...(options.allowLocal === false ? {} : { SILICA_ALLOW_LOCAL_REMOTES: "1" }),
      ...options.env,
    },
    cwd: options.cwd ?? root,
  });
  return { code, out, err };
}

async function ok(args: string[], options: Parameters<typeof run>[1] = {}): Promise<Run> {
  const result = await run(args, options);
  expect(result.err).toBe("");
  expect(result.code).toBe(EXIT.ok);
  return result;
}

const json = (r: Run) => JSON.parse(r.out);

/** Registers the fixture store as `main` and the note store as `extra`. */
async function registerBoth(): Promise<void> {
  await ok(["store", "add", "main", "--path", store]);
  await ok(["store", "add", "extra", "--path", extra]);
}

describe("silica store", () => {
  it("adds, lists, selects and removes stores in the registry", async () => {
    await ok(["store", "add", "main", "--path", store]);
    await ok(["store", "add", "extra", "--path", "extra"]);
    const list = json(await ok(["store", "list", "--json"]));
    expect(list.config).toBe(registryFile());
    expect(list.stores.map((s: { id: string; state: string }) => `${s.id} ${s.state}`)).toEqual([
      "main available",
      "extra available",
    ]);
    expect(list.default).toEqual([]);

    await ok(["store", "use", "extra"]);
    expect(json(await ok(["store", "list", "--json"])).default).toEqual(["extra"]);
    expect((await ok(["store", "list"])).out).toContain("* extra");

    await ok(["store", "remove", "extra"]);
    const after = json(await ok(["store", "list", "--json"]));
    expect(after.stores.map((s: { id: string }) => s.id)).toEqual(["main"]);
    // The active pointer went with the store; one store left, so that is the default.
    expect(after.default).toEqual(["main"]);
    expect(await readFile(registryFile(), "utf8")).not.toContain("extra");
  });

  it("keeps the registry private to its owner", async () => {
    await ok(["store", "add", "main", "--path", store]);
    expect((await stat(registryFile())).mode & 0o077).toBe(0);
  });

  it("refuses a duplicate id, an unknown store and a path that is not a directory", async () => {
    await ok(["store", "add", "main", "--path", store]);
    const duplicate = await run(["store", "add", "main", "--path", extra]);
    expect(duplicate).toMatchObject({ code: EXIT.error });
    expect(duplicate.err).toContain("already in the registry");
    expect((await run(["store", "use", "nope"])).err).toContain("has no store 'nope'");
    expect((await run(["store", "remove", "nope"])).err).toContain("has no store 'nope'");
    const file = await run(["store", "add", "f", "--path", join(store, "index.md")]);
    expect(file.code).toBe(EXIT.error);
    expect(file.err).toContain("is not a directory");
    expect(await readFile(registryFile(), "utf8")).not.toContain('"f"');
  });

  it("rejects a bad id and credentials in a remote without touching the registry", async () => {
    await ok(["store", "add", "main", "--path", store]);
    const before = await readFile(registryFile(), "utf8");
    const bad = await run(["store", "add", "Bad Id", "--path", extra]);
    expect(bad.code).toBe(EXIT.error);
    const creds = await run(["store", "add", "x", "--remote", "https://user:pw@example.com/x.git"]);
    expect(creds.code).toBe(EXIT.error);
    expect(creds.err).toContain("credentials");
    expect(await readFile(registryFile(), "utf8")).toBe(before);
  });

  it("keeps a store it cannot reach, reports why, and exits 1", async () => {
    const result = await run(["store", "add", "gone", "--remote", join(root, "gone.git")]);
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain("Added store 'gone'");
    expect(result.out).toContain("unreachable");
    const list = json(await ok(["store", "list", "--json"]));
    expect(list.stores).toMatchObject([{ id: "gone", state: "unreachable" }]);
    expect(list.stores[0].refreshError).toBeTruthy();
  });

  it("takes only registry commands' own flags", async () => {
    for (const args of [
      ["store", "add", "x", "--path", extra, "--config", "c.yaml"],
      ["store", "add", "x", "--path", extra, "--store", "y"],
      ["store", "use", "x", "--store", "y"],
      ["store", "remove", "x", "--config", "c"],
      ["directory", "add", "r", "--store", "y"],
      ["directory", "remove", "r", "--config", "c"],
    ]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(EXIT.error);
      expect(result.err).toContain("does not use --config or --store");
    }
    expect((await run(["store", "add", "x", "--path", extra, "--remote", "r"])).err).toContain(
      "not both",
    );
    expect((await run(["store", "add", "x", "--path", extra, "--branch", "b"])).err).toContain(
      "--branch goes with --remote",
    );
    for (const args of [
      ["store", "list", "--store", "y"],
      ["directory", "list", "--store", "y"],
    ]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(EXIT.error);
      expect(result.err).toContain("does not use --store");
    }
    expect((await run(["store", "bogus"])).err).toContain("silica store add|list|use|remove|which");
    expect((await run(["directory", "bogus"])).err).toContain("silica directory add|list|remove");
  });
});

describe("which store a lookup uses", () => {
  const stores = (r: Run) => json(r).stores;

  it("searches every available store when there is no default", async () => {
    await registerBoth();
    const which = json(await ok(["store", "which", "--json"]));
    expect(which).toMatchObject({ stores: ["main", "extra"], source: "all-available" });
    const result = await ok(["lookup", "--json", "port"]);
    expect(json(result).stores.map((s: { id: string }) => s.id)).toEqual(["extra", "main"]);
    const text = (await ok(["lookup", "port"])).out;
    expect(text).toContain("Silica searched 2 stores (extra, main)");
  });

  it("follows the C.14 order: --store, SILICA_STORE, .silica.yaml, active store, only store", async () => {
    await registerBoth();
    const cwd = join(root, "project");
    await mkdir(cwd);
    await writeFile(join(cwd, ".silica.yaml"), "store: extra\n");
    await ok(["store", "use", "main"]);

    const which = async (args: string[], env: Record<string, string> = {}) =>
      json(await ok(["store", "which", "--json", ...args], { cwd, env }));

    expect(await which(["--store", "main"], { SILICA_STORE: "extra" })).toMatchObject({
      stores: ["main"],
      source: "argument",
    });
    expect(await which([], { SILICA_STORE: "main" })).toMatchObject({
      stores: ["main"],
      source: "SILICA_STORE",
    });
    expect(await which([])).toMatchObject({ stores: ["extra"], source: "project" });
    await rm(join(cwd, ".silica.yaml"));
    expect(await which([])).toMatchObject({ stores: ["main"], source: "registry" });
    await ok(["store", "remove", "extra"]);
    await ok(["store", "remove", "main"]);
    await ok(["store", "add", "only", "--path", extra]);
    expect(await which([])).toMatchObject({ stores: ["only"], source: "only-store" });
  });

  it("answers from the chosen store only", async () => {
    await registerBoth();
    const cwd = join(root, "project");
    await mkdir(cwd);
    await writeFile(join(cwd, ".silica.yaml"), "stores: [extra]\n");
    const viaProject = json(await ok(["lookup", "--json", "port"], { cwd }));
    expect(viaProject.store).toBe("extra");
    const viaEnv = json(
      await ok(["lookup", "--json", "port"], { cwd, env: { SILICA_STORE: "main" } }),
    );
    expect(viaEnv.store).toBe("main");
    const viaFlag = json(
      await ok(["lookup", "--json", "--store", "extra", "port"], {
        cwd,
        env: { SILICA_STORE: "main" },
      }),
    );
    expect(viaFlag.store).toBe("extra");
  });

  it("lets an explicit configuration ignore the registry and its active store", async () => {
    await registerBoth();
    await ok(["store", "use", "extra"]);
    await writeFile(
      join(root, "silica.config.yaml"),
      `stores:\n  - { id: only, path: ${JSON.stringify(store)} }\nstate: state\n`,
    );
    const which = json(await ok(["store", "which", "--json"]));
    expect(which).toMatchObject({ stores: ["only"], source: "only-store" });
  });

  it("stops with a clear message when a single-store command is ambiguous", async () => {
    await registerBoth();
    for (const args of [["check-store"], ["verify", "--all"]]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(EXIT.error);
      expect(result.err).toContain("Several stores are available (main, extra); name one");
    }
    expect((await ok(["check-store", "--store", "main"])).out).toContain('Silica store "main"');
  });

  it("is an error to name a store that is not there", async () => {
    await registerBoth();
    const result = await run(["lookup", "--store", "nope", "port"]);
    expect(result).toMatchObject({ code: EXIT.error });
    expect(result.err).toContain("Unknown store: nope.");
    expect(stores(await ok(["store", "which", "--json", "--store", "nope"]))).toEqual(["nope"]);
  });
});

describe("silica directory", () => {
  async function setupDirectory(autoClone = false) {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const directory = await repoWith(
      root,
      "directory",
      directoryStore([
        {
          id: "service-c-ops",
          remote: ops.remote,
          title: "Service C operations",
          tags: ["service-c"],
        },
        {
          id: "team-x-handbook",
          remote: join(root, "unreadable.git"),
          title: "Team X handbook",
          audience: "restricted",
          access: "membership of team-x",
        },
      ]),
    );
    await ok(["store", "add", "main", "--path", store]);
    const added = await run([
      "directory",
      "add",
      directory.remote,
      ...(autoClone ? ["--auto-clone"] : []),
    ]);
    return { ops, directory, added };
  }

  it("subscribes, lists and unsubscribes", async () => {
    const { directory, added } = await setupDirectory();
    expect(added.code).toBe(EXIT.ok);
    expect(added.out).toContain("it lists 2 stores");
    const list = json(await ok(["directory", "list", "--json"]));
    expect(list.directories).toMatchObject([
      { remote: directory.remote, state: "available", entries: 2, autoClone: false },
    ]);
    expect((await ok(["directory", "list"])).out).toContain("available, 2 entries");
    expect((await run(["directory", "add", directory.remote])).err).toContain("already");
    await ok(["directory", "remove", directory.remote]);
    expect((await ok(["directory", "list"])).out).toBe("No directories.\n");
    expect((await run(["directory", "remove", directory.remote])).err).toContain(
      "no such directory",
    );
  });

  it("reports a directory it cannot reach and exits 1", async () => {
    const result = await run(["directory", "add", join(root, "nowhere.git")]);
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain("unreachable");
    expect(json(await ok(["directory", "list", "--json"])).directories[0].state).toBe(
      "unreachable",
    );
  });

  it("shows listed stores with how to add them, and serves none of their content", async () => {
    await setupDirectory();
    const list = await ok(["store", "list"]);
    expect(list.out).toContain("Listed in a directory, not available here:");
    expect(list.out).toContain(
      "team-x-handbook  Team X handbook (restricted) — access: membership of team-x",
    );
    expect(list.out).toContain("add it with: silica store add team-x-handbook");
    const lookup = await ok(["lookup", "--store", "main", "Service C port 9000"]);
    expect(lookup.out).not.toContain("9000");
    const named = await run(["lookup", "--store", "service-c-ops", "port"]);
    expect(named.code).toBe(EXIT.error);
    expect(named.err).toContain("listed in a directory but is not available here");
  });

  it("names a listed store when nothing available covers the query", async () => {
    await setupDirectory();
    const result = await ok(["lookup", "handbook"]);
    expect(result.out).toContain("Not available here, but listed in a directory");
    expect(result.out).toContain("team-x-handbook: Team X handbook (restricted)");
    expect(result.out).toContain("access: membership of team-x");
    const asJson = json(await ok(["lookup", "--json", "handbook"]));
    expect(asJson.listed).toMatchObject([
      { id: "team-x-handbook", access: "membership of team-x" },
    ]);
  });

  it("makes a listed store available only when asked to add it", async () => {
    const { ops } = await setupDirectory();
    const stateStores = join(root, "state", "stores", "service-c-ops");
    await expect(access(stateStores)).rejects.toThrow();
    const added = await ok(["store", "add", "service-c-ops"]);
    expect(added.out).toContain("it is available");
    expect(await readFile(registryFile(), "utf8")).toContain(JSON.stringify(ops.remote));
    await access(join(stateStores, ".git"));
    const list = json(await ok(["store", "list", "--json"]));
    expect(list.stores.map((s: { id: string; state: string }) => `${s.id} ${s.state}`)).toEqual([
      "main available",
      "service-c-ops available",
    ]);
    expect(list.listed.map((l: { id: string }) => l.id)).toEqual(["team-x-handbook"]);
    expect(list.clashes).toEqual([]);
    const answer = json(await ok(["lookup", "--json", "--store", "service-c-ops", "port"]));
    expect(answer.facts[0].value).toContain("9000");
  });

  it("keeps an entry it cannot clone, reports it unreachable, and serves none of it", async () => {
    await setupDirectory();
    const result = await run(["store", "add", "team-x-handbook"]);
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain("unreachable");
    const list = json(await ok(["store", "list", "--json"]));
    expect(list.stores.find((s: { id: string }) => s.id === "team-x-handbook")).toMatchObject({
      state: "unreachable",
    });
    const named = await run(["lookup", "--store", "team-x-handbook", "port"]);
    expect(named.err).toContain("Store team-x-handbook is unreachable");
  });

  it("clones what a directory lists when it was added with --auto-clone", async () => {
    await setupDirectory(true);
    const list = json(await ok(["store", "list", "--json"]));
    const states = list.stores.map(
      (s: { id: string; state: string; origin: string }) => `${s.id} ${s.state} ${s.origin}`,
    );
    expect(states).toEqual([
      "main available configured",
      "service-c-ops available directory",
      "team-x-handbook unreachable directory",
    ]);
    expect(list.listed).toEqual([]);
  });

  it("will not add a listed store whose remote is not an https URL, unless allowed", async () => {
    await setupDirectory();
    const refused = await run(["store", "add", "service-c-ops"], { allowLocal: false });
    expect(refused.code).toBe(EXIT.error);
    expect(refused.err).toContain("not an https URL");
    expect(await readFile(registryFile(), "utf8")).not.toContain("service-c-ops");
    await expect(access(join(root, "state", "stores", "service-c-ops"))).rejects.toThrow();
  });

  it("will not auto-clone a listed remote that is not an https URL, unless allowed", async () => {
    const directory = await repoWith(
      root,
      "directory-auto",
      directoryStore([{ id: "auto-x", remote: join(root, "auto-x.git") }]),
    );
    await run(["directory", "add", directory.remote, "--auto-clone"], { allowLocal: false });
    const list = json(await ok(["store", "list", "--json"], { allowLocal: false }));
    const auto = list.stores.find((s: { id: string }) => s.id === "auto-x");
    expect(auto.state).toBe("unreachable");
    expect(auto.refreshError).toContain("not an https URL");
    await expect(access(join(root, "state", "stores", "auto-x"))).rejects.toThrow();
  });

  it("reports an id clash and lets the local store win", async () => {
    const { ops } = await setupDirectory();
    await ok(["store", "add", "service-c-ops", "--path", extra]);
    const list = json(await ok(["store", "list", "--json"]));
    expect(list.clashes).toMatchObject([
      { id: "service-c-ops", message: expect.stringContaining("configured here is used") },
    ]);
    expect(list.listed.map((l: { id: string }) => l.id)).toEqual(["team-x-handbook"]);
    expect((await ok(["store", "list"])).out).toContain("Ignored entry of");
    const answer = json(await ok(["lookup", "--json", "--store", "service-c-ops", "port"]));
    expect(answer.facts[0].value).toContain("9000");
    expect(ops.remote).toBeTruthy();
  });

  it("shows directories, listed stores and unreachable stores in status", async () => {
    await setupDirectory();
    await run(["store", "add", "gone", "--remote", join(root, "gone.git")]);
    const status = json(await ok(["status", "--json"]));
    expect(status.directories).toMatchObject([{ state: "available", entries: 2 }]);
    expect(status.listed.map((l: { id: string }) => l.id)).toEqual([
      "service-c-ops",
      "team-x-handbook",
    ]);
    expect(status.stores.find((s: { id: string }) => s.id === "gone")).toMatchObject({
      state: "unreachable",
    });
    const text = (await ok(["status"])).out;
    expect(text).toContain("gone  unreachable");
    expect(text).toContain("Listed, not available here:");
    expect(text).toContain("Directories:");
  });
});

describe("silica store add from a directory", () => {
  it("takes no --branch: the directory's entry has its own", async () => {
    const result = await run(["store", "add", "service-c-ops", "--branch", "main"]);
    expect(result.code).toBe(EXIT.error);
    expect(result.err).toContain("--branch goes with --remote");
  });

  it("says a store is already in the registry before looking at any directory", async () => {
    await ok(["store", "add", "main", "--path", store]);
    const result = await run(["store", "add", "main"]);
    expect(result.code).toBe(EXIT.error);
    expect(result.err).toContain("already in the registry");
  });

  it("says a store is already served by an auto-cloning directory, not that none lists it", async () => {
    const ops = await repoWith(root, "ops", noteStore("Ops", "Service C listens on port 9000."));
    const directory = await repoWith(
      root,
      "directory",
      directoryStore([{ id: "service-c-ops", remote: ops.remote }]),
    );
    await ok(["directory", "add", directory.remote, "--auto-clone"]);
    const result = await run(["store", "add", "service-c-ops"]);
    expect(result.code).toBe(EXIT.error);
    expect(result.err).toContain("already served from a directory");
    expect(result.err).not.toContain("No directory in your registry lists");
  });
});

describe("check-store on a directory", () => {
  const FIXTURE_DIRECTORY = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "fixtures",
    "store-directory",
  );

  it("passes the fixture directory", async () => {
    const result = await run(["check-store", FIXTURE_DIRECTORY, "--json"]);
    expect(result.code).toBe(EXIT.ok);
    expect(json(result).errors).toEqual([]);
  });

  it("fails on a repeated id and a missing listing", async () => {
    const dir = join(root, "dir");
    await writeFiles(
      dir,
      directoryStore([
        { id: "service-a", remote: "https://example.com/a.git" },
        { id: "service-b", remote: "https://example.com/b.git" },
      ]),
    );
    await writeFiles(dir, {
      "stores/b.md": (await readFile(join(dir, "stores/service-a.md"), "utf8")).replace(
        "# service-a",
        "# again",
      ),
      "stores/c.md": "---\ntype: Knowledge Store\ntitle: C\n---\n\n# C\n",
    });
    const result = await run(["check-store", dir, "--json"]);
    expect(result.code).toBe(EXIT.failed);
    const messages = json(result).errors.map(
      (e: { file: string; message: string }) => `${e.file}: ${e.message}`,
    );
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "stores/service-a.md: store id 'service-a' is already listed by stores/b.md",
        ),
        expect.stringContaining("stores/c.md: a Knowledge Store concept needs x-silica.store"),
      ]),
    );
  });
});
