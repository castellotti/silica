// The user registry (`registry.yaml`) and the project file (`.silica.yaml`): where they are, how
// they are read and how the registry is written back (C.14).

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type DirectoryEntry,
  type Issue,
  type ProjectFile,
  type RegistryFile,
  type StoreEntry,
  validateProjectFile,
  validateRegistry,
} from "@castellotti/core";
import { parseYaml } from "@castellotti/store-okf";
import { ConfigError } from "./config.ts";

/** The project file looked for in the working directory. */
export const PROJECT_FILE = ".silica.yaml";
/** The registry's file name. */
export const REGISTRY_FILE = "registry.yaml";

/**
 * Where the user registry lives: `$SILICA_HOME/registry.yaml`, else
 * `$XDG_CONFIG_HOME/silica/registry.yaml`, else `~/.config/silica/registry.yaml`.
 */
export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SILICA_HOME) return join(resolve(env.SILICA_HOME), REGISTRY_FILE);
  const xdg = env.XDG_CONFIG_HOME;
  const config = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".config");
  return join(config, "silica", REGISTRY_FILE);
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ConfigError(path, [{ path: "", message: "the file cannot be read" }]);
  }
}

function parse(text: string, path: string): unknown {
  const parsed = parseYaml(text);
  if (!parsed.ok) throw new ConfigError(path, [{ path: "", message: parsed.message }]);
  return parsed.value;
}

function fail(path: string, errors: readonly Issue[]): never {
  throw new ConfigError(path, errors);
}

/** Whether the registry file exists. */
export async function registryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Reads the registry; an absent file is an empty registry. Relative store paths are resolved
 * against the registry's directory.
 */
export async function readRegistry(path: string): Promise<RegistryFile> {
  const text = await readIfExists(path);
  if (text === undefined) return { stores: [], directories: [] };
  const result = validateRegistry(parse(text, path));
  if (!result.ok) fail(path, result.errors);
  const base = dirname(path);
  for (const store of result.value.stores) {
    if (store.path !== undefined && !isAbsolute(store.path)) store.path = resolve(base, store.path);
  }
  return result.value;
}

/** The project's `.silica.yaml` in `dir`, or undefined when there is none. */
export async function readProjectFile(dir: string): Promise<ProjectFile | undefined> {
  const path = join(dir, PROJECT_FILE);
  const text = await readIfExists(path);
  if (text === undefined) return undefined;
  const result = validateProjectFile(parse(text, path));
  if (!result.ok) fail(path, result.errors);
  return result.value;
}

/** A string as a YAML scalar: JSON strings are valid double-quoted YAML. */
const q = (s: string): string => JSON.stringify(s);

/** The registry as YAML text. */
export function renderRegistry(registry: RegistryFile): string {
  const lines = ["# Silica registry: the stores and directories this user has added.", ""];
  if (registry.active !== undefined) lines.push(`active: ${q(registry.active)}`);
  lines.push(registry.stores.length === 0 ? "stores: []" : "stores:");
  for (const s of registry.stores) {
    lines.push(`  - id: ${q(s.id)}`);
    if (s.path !== undefined) lines.push(`    path: ${q(s.path)}`);
    if (s.remote !== undefined) lines.push(`    remote: ${q(s.remote)}`);
    if (s.branch !== undefined) lines.push(`    branch: ${q(s.branch)}`);
    if (s.refresh !== undefined) lines.push(`    refresh: ${q(`${s.refresh}ms`)}`);
  }
  lines.push(registry.directories.length === 0 ? "directories: []" : "directories:");
  for (const d of registry.directories) {
    lines.push(`  - remote: ${q(d.remote)}`);
    if (d.branch !== undefined) lines.push(`    branch: ${q(d.branch)}`);
    lines.push(`    autoClone: ${d.autoClone}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Writes the registry: validated first (a bug must not leave an unreadable file), then written to
 * a temporary file and renamed into place. The file may name private repositories, so it is
 * readable by its owner only.
 */
export async function writeRegistry(path: string, registry: RegistryFile): Promise<void> {
  const text = renderRegistry(registry);
  const check = validateRegistry(parse(text, path));
  if (!check.ok) fail(path, check.errors);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    // A stale temp file (or a link planted at its name) must not decide the mode or the target.
    await rm(temp, { force: true });
    await writeFile(temp, text, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/** A registry change that cannot be made (unknown id, duplicate). */
export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

/** The registry with `entry` added; its id must be new. */
export function withStore(registry: RegistryFile, entry: StoreEntry): RegistryFile {
  if (registry.stores.some((s) => s.id === entry.id)) {
    throw new RegistryError(
      `A store with the id '${entry.id}' is already in the registry; remove it first.`,
    );
  }
  return { ...registry, stores: [...registry.stores, entry] };
}

/** The registry without store `id`; the active pointer is cleared if it pointed there. */
export function withoutStore(registry: RegistryFile, id: string): RegistryFile {
  if (!registry.stores.some((s) => s.id === id)) {
    throw new RegistryError(`The registry has no store '${id}'.`);
  }
  const { active, ...rest } = registry;
  const next: RegistryFile = { ...rest, stores: registry.stores.filter((s) => s.id !== id) };
  if (active !== undefined && active !== id) next.active = active;
  return next;
}

/** The registry with `id` as the active store; it must be in the registry. */
export function withActive(registry: RegistryFile, id: string): RegistryFile {
  if (!registry.stores.some((s) => s.id === id)) {
    throw new RegistryError(`The registry has no store '${id}'; add it first.`);
  }
  return { ...registry, active: id };
}

const sameDirectory = (a: DirectoryEntry, remote: string, branch: string | undefined) =>
  a.remote === remote && a.branch === branch;

/** The registry with a directory added; the same remote and branch cannot be added twice. */
export function withDirectory(registry: RegistryFile, entry: DirectoryEntry): RegistryFile {
  if (registry.directories.some((d) => sameDirectory(d, entry.remote, entry.branch))) {
    throw new RegistryError("That directory is already in the registry.");
  }
  return { ...registry, directories: [...registry.directories, entry] };
}

/** The registry without the directory with this remote (and branch). */
export function withoutDirectory(
  registry: RegistryFile,
  remote: string,
  branch: string | undefined,
): RegistryFile {
  if (!registry.directories.some((d) => sameDirectory(d, remote, branch))) {
    throw new RegistryError("The registry has no such directory.");
  }
  return {
    ...registry,
    directories: registry.directories.filter((d) => !sameDirectory(d, remote, branch)),
  };
}
