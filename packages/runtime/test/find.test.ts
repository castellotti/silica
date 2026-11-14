import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, findDeployment, NoDeploymentError } from "../src/index.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-find-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A deployment file naming one store `id` at `path`. */
async function deploymentFile(file: string, id: string, path = "/stores/x"): Promise<void> {
  await writeFile(file, `stores:\n  - { id: ${id}, path: ${path} }\nstate: state\n`);
}

async function storeDir(dir: string): Promise<void> {
  await mkdir(join(dir, ".silica"), { recursive: true });
  await writeFile(join(dir, ".silica", "config.yaml"), "format: okf\n");
}

const ids = (found: { config: { stores: Array<{ id: string }> } }) =>
  found.config.stores.map((s) => s.id);

/** An environment whose registry location holds no registry, so a real one is never read. */
const home = (extra: Record<string, string> = {}) => ({
  SILICA_HOME: join(root, "no-registry"),
  ...extra,
});

describe("findDeployment", () => {
  it("takes each layer in order: flag, SILICA_CONFIG, working directory, variables, store", async () => {
    const cwd = join(root, "store", "sub");
    await storeDir(join(root, "store"));
    await mkdir(cwd, { recursive: true });
    await deploymentFile(join(root, "flag.yaml"), "flag");
    await deploymentFile(join(root, "env.yaml"), "env");
    await deploymentFile(join(cwd, "silica.config.yaml"), "local");
    const env = {
      ...home(),
      SILICA_CONFIG: join(root, "env.yaml"),
      SILICA_STORE_PATH: "/stores/y",
      SILICA_STATE_DIR: join(root, "state"),
    };

    expect(ids(await findDeployment({ config: "../../flag.yaml", env, cwd }))).toEqual(["flag"]);
    expect(ids(await findDeployment({ env, cwd }))).toEqual(["env"]);
    const { SILICA_CONFIG: _, ...noConfig } = env;
    const local = await findDeployment({ env: noConfig, cwd });
    expect(ids(local)).toEqual(["local"]);
    expect(local.source).toBe(join(cwd, "silica.config.yaml"));
    await rm(join(cwd, "silica.config.yaml"));
    const fromEnv = await findDeployment({ env: noConfig, cwd });
    expect(fromEnv.config.stores[0]?.path).toBe("/stores/y");
    const { SILICA_STORE_PATH: __, ...onlyState } = noConfig;
    const enclosing = await findDeployment({ env: onlyState, cwd });
    expect(enclosing.config.stores).toMatchObject([{ id: "main", path: join(root, "store") }]);
    expect(enclosing.source).toBe(join(root, "store"));
    expect(enclosing.stateDir).toBe(join(root, "state"));
  });

  it("looks for silica.config.yaml in the working directory only", async () => {
    const cwd = join(root, "a", "b");
    await mkdir(cwd, { recursive: true });
    await deploymentFile(join(root, "a", "silica.config.yaml"), "parent");
    await expect(findDeployment({ env: home(), cwd })).rejects.toThrow(NoDeploymentError);
  });

  it("ignores an empty SILICA_CONFIG and a directory named like a configuration", async () => {
    await mkdir(join(root, "silica.config.yaml"));
    await storeDir(root);
    const found = await findDeployment({
      env: home({ SILICA_CONFIG: "", SILICA_STATE_DIR: "/s" }),
      cwd: root,
    });
    expect(found.source).toBe(root);
  });

  it("treats an empty --config like no flag, as it does an empty SILICA_CONFIG", async () => {
    await storeDir(root);
    const found = await findDeployment({
      config: "",
      env: home({ SILICA_STATE_DIR: "/s" }),
      cwd: root,
    });
    expect(found.source).toBe(root);
  });

  it("uses the default state directory for an enclosing store", async () => {
    await storeDir(root);
    const found = await findDeployment({
      env: home({ XDG_STATE_HOME: join(root, "xdg") }),
      cwd: root,
    });
    expect(found.stateDir).toBe(join(root, "xdg", "silica"));
  });

  it("explains what to do when nothing is found", async () => {
    await expect(findDeployment({ env: home(), cwd: root })).rejects.toThrow(
      /--config <file>.*SILICA_CONFIG.*silica\.config\.yaml.*\.silica\/config\.yaml/,
    );
  });

  it("reports a named file that does not exist as a configuration error", async () => {
    const error = await findDeployment({ config: "missing.yaml", env: home(), cwd: root }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("does not exist");
  });
});
