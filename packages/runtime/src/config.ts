// Loading the deployment configuration: from `silica.config.yaml`, from environment variables for
// a single store, or from the store directory a command runs in. Relative paths are resolved
// against the configuration file's directory.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type DeploymentConfig, type Issue, validateDeploymentConfig } from "@castellotti/core";
import { parseYaml } from "@castellotti/store-okf";
import { readProjectFile, readRegistry, registryExists, registryPath } from "./registry.ts";

/** A configuration that cannot be used; `issues` lists each problem with its path. */
export class ConfigError extends Error {
  readonly issues: readonly Issue[];
  constructor(source: string, issues: readonly Issue[]) {
    super(
      `${source} is not a valid Silica configuration: ` +
        issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; "),
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** No deployment configuration was found (see {@link findDeployment}). */
export class NoDeploymentError extends Error {
  constructor(cwd: string) {
    super(
      `No Silica configuration was found for ${cwd}: pass --config <file>, set SILICA_CONFIG or ` +
        `SILICA_STORE_PATH, add ${DEPLOYMENT_FILE}, add a store with 'silica store add', or run inside a store (a directory with ` +
        `${STORE_CONFIG}).`,
    );
    this.name = "NoDeploymentError";
  }
}

/** The deployment file looked for in the working directory. */
export const DEPLOYMENT_FILE = "silica.config.yaml";
/** The file that marks a directory as a store. */
export const STORE_CONFIG = ".silica/config.yaml";

/** A deployment configuration with every path absolute. */
export interface LoadedConfig {
  config: DeploymentConfig;
  /** Absolute state directory. */
  stateDir: string;
}

/** Where the default store comes from when a call names none (see `resolveScope`). */
export interface ScopeDefaults {
  /** `SILICA_STORE`. */
  env?: string;
  /** The stores named by the working directory's `.silica.yaml`. */
  project?: string[];
  /** The registry's `active` store. */
  active?: string;
}

/** A deployment and where it was found, for messages. */
export interface FoundDeployment extends LoadedConfig {
  /** The configuration file, the registry, the store directory, or the environment variables. */
  source: string;
  defaults: ScopeDefaults;
}

export interface FindOptions {
  /** A configuration file named on the command line. */
  config?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/**
 * Finds the deployment a command runs against. The first of these wins:
 *
 * 1. `config` (a command-line flag), or the file named by `SILICA_CONFIG`;
 * 2. `silica.config.yaml` in the working directory;
 * 3. the `SILICA_STORE_*` variables (see {@link deploymentFromEnv});
 * 4. the user registry (see {@link registryPath}), if the file exists: its stores and directories;
 * 5. the nearest directory, from the working directory up, that holds `.silica/config.yaml`, as
 *    the only store (state directory: `SILICA_STATE_DIR` or the default).
 *
 * Whatever the layer, `SILICA_STORE` and the working directory's `.silica.yaml` say which store a
 * call is about when it names none; the registry's `active` store does so only for layer 4.
 */
export async function findDeployment(options: FindOptions = {}): Promise<FoundDeployment> {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const project = await readProjectFile(cwd);
  const defaults: ScopeDefaults = {};
  if (env.SILICA_STORE) defaults.env = env.SILICA_STORE;
  if (project) defaults.project = project.stores;
  const found = async (loaded: LoadedConfig, source: string): Promise<FoundDeployment> => ({
    ...loaded,
    source,
    defaults,
  });

  const named = options.config || env.SILICA_CONFIG || undefined;
  if (named !== undefined) {
    const path = resolve(cwd, named);
    return found(await loadDeploymentConfig(path, env), path);
  }
  const local = join(cwd, DEPLOYMENT_FILE);
  if (await isFile(local)) return found(await loadDeploymentConfig(local, env), local);
  const fromEnv = deploymentFromEnv(env, cwd);
  if (fromEnv) return found(fromEnv, ENV_SOURCE);
  const registry = registryPath(env);
  // An empty registry (everything removed) must not hide the store around the working directory.
  let empty: LoadedConfig | undefined;
  if (await registryExists(registry)) {
    const loaded = await deploymentFromRegistry(env);
    if (loaded.config.stores.length > 0 || loaded.config.directories.length > 0) {
      if (loaded.active !== undefined) defaults.active = loaded.active;
      return found(loaded, registry);
    }
    empty = loaded;
  }
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (await isFile(join(dir, STORE_CONFIG))) {
      const raw: Record<string, unknown> = { stores: [{ id: "main", path: dir }] };
      if (env.SILICA_STATE_DIR) raw.state = env.SILICA_STATE_DIR;
      return found(finish(raw, join(dir, STORE_CONFIG), cwd, env), dir);
    }
    if (dirname(dir) === dir) {
      if (empty !== undefined) return found(empty, registry);
      throw new NoDeploymentError(cwd);
    }
  }
}

/** The user registry as a deployment, and its active store. The file may be absent (empty). */
export async function deploymentFromRegistry(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedConfig & { active?: string }> {
  const path = registryPath(env);
  const file = await readRegistry(path);
  const raw: Record<string, unknown> = { stores: file.stores, directories: file.directories };
  if (env.SILICA_STATE_DIR) raw.state = env.SILICA_STATE_DIR;
  const loaded = finish(raw, path, dirname(path), env);
  return file.active === undefined ? loaded : { ...loaded, active: file.active };
}

const ENV_SOURCE = "the SILICA_* environment variables";

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Reads and validates `silica.config.yaml`. */
export async function loadDeploymentConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedConfig> {
  const absolute = resolve(path);
  let text: string;
  try {
    text = await readFile(absolute, "utf8");
  } catch (e) {
    const reason =
      (e as NodeJS.ErrnoException).code === "ENOENT" ? "does not exist" : "cannot be read";
    throw new ConfigError(absolute, [{ path: "", message: `the file ${reason}` }]);
  }
  const parsed = parseYaml(text);
  if (!parsed.ok) throw new ConfigError(absolute, [{ path: "", message: parsed.message }]);
  return finish(parsed.value, absolute, dirname(absolute), env);
}

/**
 * A single-store deployment from the environment: `SILICA_STORE_PATH` or `SILICA_STORE_REMOTE`
 * (with `SILICA_STORE_BRANCH`), and optionally `SILICA_STATE_DIR`. Undefined if neither store
 * variable is set.
 */
export function deploymentFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): LoadedConfig | undefined {
  const path = env.SILICA_STORE_PATH;
  const remote = env.SILICA_STORE_REMOTE;
  if (!path && !remote) return undefined;
  const store: Record<string, string> = { id: "main" };
  if (path) store.path = path;
  if (remote) store.remote = remote;
  if (env.SILICA_STORE_BRANCH) store.branch = env.SILICA_STORE_BRANCH;
  const raw: Record<string, unknown> = { stores: [store] };
  if (env.SILICA_STATE_DIR) raw.state = env.SILICA_STATE_DIR;
  return finish(raw, ENV_SOURCE, cwd, env);
}

function finish(raw: unknown, source: string, base: string, env: NodeJS.ProcessEnv): LoadedConfig {
  const result = validateDeploymentConfig(raw);
  if (!result.ok) throw new ConfigError(source, result.errors);
  const config = result.value;
  for (const store of config.stores) {
    if (store.path !== undefined) store.path = absolute(store.path, base);
  }
  for (const repo of config.upstream?.repos ?? []) {
    if (repo.checkout !== undefined) repo.checkout = absolute(repo.checkout, base);
  }
  const stateDir = config.state !== undefined ? absolute(config.state, base) : defaultStateDir(env);
  config.state = stateDir;
  return { config, stateDir };
}

function absolute(path: string, base: string): string {
  const expanded = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
  return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}

/** `$XDG_STATE_HOME/silica`, or `~/.local/state/silica`. */
function defaultStateDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state"), "silica");
}
