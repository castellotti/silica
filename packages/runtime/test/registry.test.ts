import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  findDeployment,
  PROJECT_FILE,
  readProjectFile,
  readRegistry,
  registryPath,
  renderRegistry,
  writeRegistry,
} from "../src/index.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-registry-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("registryPath", () => {
  it("honours SILICA_HOME, then XDG_CONFIG_HOME, then the home directory", () => {
    expect(registryPath({ SILICA_HOME: "/h", XDG_CONFIG_HOME: "/x", HOME: "/u" })).toBe(
      "/h/registry.yaml",
    );
    expect(registryPath({ XDG_CONFIG_HOME: "/x", HOME: "/u" })).toBe("/x/silica/registry.yaml");
    expect(registryPath({ HOME: "/u" })).toBe("/u/.config/silica/registry.yaml");
  });

  it("ignores a relative XDG_CONFIG_HOME", () => {
    expect(registryPath({ XDG_CONFIG_HOME: "rel", HOME: "/u" })).toBe(
      "/u/.config/silica/registry.yaml",
    );
  });
});

describe("registry file", () => {
  const sample = {
    active: "service-a",
    stores: [
      { id: "service-a", remote: "https://example.com/a.git", branch: "main", refresh: 90_000 },
      { id: "service-b", path: '/stores/with "quotes" and ünïcode\\' },
    ],
    directories: [
      { remote: "https://example.com/dir.git", autoClone: true },
      { remote: "https://example.com/dir2.git", branch: "next", autoClone: false },
    ],
  };

  it("round-trips through the file, whatever the strings contain", async () => {
    const path = join(root, "silica", "registry.yaml");
    await writeRegistry(path, sample);
    expect(await readRegistry(path)).toEqual(sample);
  });

  it("is private to its owner", async () => {
    const path = join(root, "silica", "registry.yaml");
    await writeRegistry(path, sample);
    expect((await stat(path)).mode & 0o077).toBe(0);
  });

  it("renders an empty registry as readable YAML", async () => {
    const text = renderRegistry({ stores: [], directories: [] });
    expect(text).toContain("stores: []");
    expect(text).toContain("directories: []");
    const path = join(root, "registry.yaml");
    await writeFile(path, text);
    expect(await readRegistry(path)).toEqual({ stores: [], directories: [] });
  });

  it("treats an absent file as an empty registry", async () => {
    expect(await readRegistry(join(root, "none.yaml"))).toEqual({ stores: [], directories: [] });
  });

  it("resolves relative store paths against the registry's directory", async () => {
    const path = join(root, "cfg", "registry.yaml");
    await mkdir(join(root, "cfg"));
    await writeFile(path, "stores:\n  - { id: local, path: ../stores/x }\n");
    expect((await readRegistry(path)).stores[0]?.path).toBe(join(root, "stores", "x"));
  });

  it("names the file and the problem when it is invalid", async () => {
    const path = join(root, "registry.yaml");
    await writeFile(path, "activ: x\n");
    const error = await readRegistry(path).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(path);
    expect((error as Error).message).toContain('unknown key "activ"');
    await writeFile(path, "stores: [\n");
    await expect(readRegistry(path)).rejects.toBeInstanceOf(ConfigError);
  });

  it("refuses to write an invalid registry and leaves the old file and no temp file", async () => {
    const path = join(root, "registry.yaml");
    await writeRegistry(path, { stores: [{ id: "service-a", path: "/a" }], directories: [] });
    const before = await readFile(path, "utf8");
    await expect(
      writeRegistry(path, {
        active: "missing",
        stores: [{ id: "service-a", path: "/a" }],
        directories: [],
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await readdir(root)).toEqual(["registry.yaml"]);
  });
});

describe("writing the registry", () => {
  it("creates its directory for its owner only", async () => {
    const path = join(root, "new", "silica", "registry.yaml");
    await writeRegistry(path, { stores: [], directories: [] });
    expect((await stat(join(root, "new", "silica"))).mode & 0o077).toBe(0);
    expect((await stat(path)).mode & 0o077).toBe(0);
  });

  it("replaces the file by renaming a finished one into place", async () => {
    const path = join(root, "registry.yaml");
    await writeRegistry(path, { stores: [], directories: [] });
    const before = (await stat(path)).ino;
    await writeRegistry(path, { stores: [{ id: "service-a", path: "/a" }], directories: [] });
    expect((await stat(path)).ino).not.toBe(before);
    expect(await readFile(path, "utf8")).toContain("service-a");
  });

  it("leaves no temporary file when the file cannot be put in place", async () => {
    const path = join(root, "registry.yaml");
    await mkdir(path); // a directory where the file should go: the rename fails
    await expect(writeRegistry(path, { stores: [], directories: [] })).rejects.toThrow();
    expect(await readdir(root)).toEqual(["registry.yaml"]);
  });

  it("does not follow a link or reuse a file left at the temporary name", async () => {
    const path = join(root, "registry.yaml");
    const victim = join(root, "victim");
    await writeFile(victim, "keep");
    await symlink(victim, `${path}.${process.pid}.tmp`);
    await writeRegistry(path, { stores: [], directories: [] });
    expect(await readFile(victim, "utf8")).toBe("keep");
    const stale = `${path}.${process.pid}.tmp`;
    await writeFile(stale, "old", { mode: 0o644 });
    await writeRegistry(path, { stores: [], directories: [] });
    expect((await stat(path)).mode & 0o077).toBe(0);
  });
});

describe("project file", () => {
  it("is read from the working directory", async () => {
    expect(await readProjectFile(root)).toBeUndefined();
    await writeFile(join(root, PROJECT_FILE), "stores: [service-a, service-b]\n");
    expect(await readProjectFile(root)).toEqual({ stores: ["service-a", "service-b"] });
  });

  it("is an error when invalid, and names the file", async () => {
    await writeFile(join(root, PROJECT_FILE), "store: a\nstores: [b]\n");
    const error = await readProjectFile(root).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(join(root, PROJECT_FILE));
  });
});

describe("findDeployment with a registry", () => {
  const ids = (found: { config: { stores: Array<{ id: string }> } }) =>
    found.config.stores.map((s) => s.id);

  async function setup() {
    const home = join(root, "home");
    const cwd = join(root, "work");
    await mkdir(cwd, { recursive: true });
    await writeRegistry(join(home, "registry.yaml"), {
      active: "reg-b",
      stores: [
        { id: "reg-a", path: join(root, "a") },
        { id: "reg-b", remote: "https://example.com/b.git" },
      ],
      directories: [{ remote: "https://example.com/dir.git", autoClone: false }],
    });
    return { env: { SILICA_HOME: home, SILICA_STATE_DIR: join(root, "state") }, cwd };
  }

  it("takes the registry's stores, directories and active store", async () => {
    const { env, cwd } = await setup();
    const found = await findDeployment({ env, cwd });
    expect(ids(found)).toEqual(["reg-a", "reg-b"]);
    expect(found.config.directories).toEqual([
      { remote: "https://example.com/dir.git", autoClone: false },
    ]);
    expect(found.defaults).toEqual({ active: "reg-b" });
    expect(found.source).toBe(join(env.SILICA_HOME, "registry.yaml"));
    expect(found.stateDir).toBe(join(root, "state"));
  });

  it("is used instead of the store around the working directory", async () => {
    const { env, cwd } = await setup();
    await mkdir(join(cwd, ".silica"));
    await writeFile(join(cwd, ".silica", "config.yaml"), "format: okf\n");
    expect(ids(await findDeployment({ env, cwd }))).toEqual(["reg-a", "reg-b"]);
  });

  it("falls back to the store around the working directory when there is no registry", async () => {
    const { cwd } = await setup();
    await mkdir(join(cwd, ".silica"));
    await writeFile(join(cwd, ".silica", "config.yaml"), "format: okf\n");
    const env = { SILICA_HOME: join(root, "no-registry-here") };
    expect(ids(await findDeployment({ env, cwd }))).toEqual(["main"]);
  });

  it("is ignored when a configuration is named, found or given by variables", async () => {
    const { env, cwd } = await setup();
    await writeFile(join(cwd, "silica.config.yaml"), "stores:\n  - { id: local, path: /s }\n");
    const local = await findDeployment({ env, cwd });
    expect(ids(local)).toEqual(["local"]);
    expect(local.defaults).toEqual({});
    await rm(join(cwd, "silica.config.yaml"));
    const fromVars = await findDeployment({ env: { ...env, SILICA_STORE_PATH: "/s" }, cwd });
    expect(ids(fromVars)).toEqual(["main"]);
    expect(fromVars.defaults).toEqual({});
  });

  it("reports SILICA_STORE and the project file as defaults in every layer", async () => {
    const { env, cwd } = await setup();
    await writeFile(join(cwd, PROJECT_FILE), "stores: [reg-a]\n");
    const found = await findDeployment({ env: { ...env, SILICA_STORE: "reg-b" }, cwd });
    expect(found.defaults).toEqual({ env: "reg-b", project: ["reg-a"], active: "reg-b" });
    await writeFile(join(cwd, "silica.config.yaml"), "stores:\n  - { id: local, path: /s }\n");
    const local = await findDeployment({ env: { ...env, SILICA_STORE: "x" }, cwd });
    expect(local.defaults).toEqual({ env: "x", project: ["reg-a"] });
  });

  it("takes no default from an empty SILICA_STORE", async () => {
    const { env, cwd } = await setup();
    const found = await findDeployment({ env: { ...env, SILICA_STORE: "" }, cwd });
    expect(found.defaults).toEqual({ active: "reg-b" });
  });

  it("does not hide the store around the working directory when it holds nothing", async () => {
    const { env, cwd } = await setup();
    await writeRegistry(join(env.SILICA_HOME, "registry.yaml"), { stores: [], directories: [] });
    await mkdir(join(cwd, ".silica"));
    await writeFile(join(cwd, ".silica", "config.yaml"), "format: okf\n");
    const found = await findDeployment({ env, cwd });
    expect(ids(found)).toEqual(["main"]);
    // With no store around, the (empty) registry is what the commands work on.
    const bare = join(root, "bare");
    await mkdir(bare);
    const empty = await findDeployment({ env, cwd: bare });
    expect(ids(empty)).toEqual([]);
    expect(empty.source).toBe(join(env.SILICA_HOME, "registry.yaml"));
  });

  it("uses a registry that has only directories", async () => {
    const { env, cwd } = await setup();
    await writeRegistry(join(env.SILICA_HOME, "registry.yaml"), {
      stores: [],
      directories: [{ remote: "https://example.com/dir.git", autoClone: false }],
    });
    await mkdir(join(cwd, ".silica"));
    await writeFile(join(cwd, ".silica", "config.yaml"), "format: okf\n");
    expect(ids(await findDeployment({ env, cwd }))).toEqual([]);
  });

  it("fails clearly on an invalid registry rather than falling back", async () => {
    const { env, cwd } = await setup();
    await writeFile(join(env.SILICA_HOME, "registry.yaml"), "stores: nope\n");
    await expect(findDeployment({ env, cwd })).rejects.toBeInstanceOf(ConfigError);
  });
});
