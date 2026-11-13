// Loading the deployment configuration: from `silica.config.yaml`, or from environment variables
// for a single store. Relative paths are resolved against the configuration file's directory.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type DeploymentConfig, type Issue, validateDeploymentConfig } from "@silica/core";
import { parseYaml } from "@silica/store-okf";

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

/** A deployment configuration with every path absolute. */
export interface LoadedConfig {
  config: DeploymentConfig;
  /** Absolute state directory. */
  stateDir: string;
}

/** Reads and validates `silica.config.yaml`. */
export async function loadDeploymentConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedConfig> {
  const absolute = resolve(path);
  const parsed = parseYaml(await readFile(absolute, "utf8"));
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
  return finish(raw, "the SILICA_* environment variables", cwd, env);
}

function finish(raw: unknown, source: string, base: string, env: NodeJS.ProcessEnv): LoadedConfig {
  const result = validateDeploymentConfig(raw);
  if (!result.ok) throw new ConfigError(source, result.errors);
  const config = result.value;
  for (const store of config.stores) {
    if (store.path !== undefined) store.path = absolute(store.path, base);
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
