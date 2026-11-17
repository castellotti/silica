// `silica store …` and `silica directory …`: the user registry and the directories (C.14).

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { oneLine, resolveScope, type Scope, type StoreEntry } from "@castellotti/core";
import {
  type Clash,
  type DirectoryStatus,
  deploymentFromRegistry,
  type Engine,
  isHttpsRemote,
  type ListedStore,
  readRegistry,
  registryPath,
  type StoreStatus,
  withActive,
  withDirectory,
  withoutDirectory,
  withoutStore,
  withStore,
  writeRegistry,
} from "@castellotti/runtime";
import {
  allowLocalRemotes,
  EXIT,
  helped,
  type Io,
  parse,
  print,
  runEngine,
  UsageError,
  type Values,
  withEngine,
} from "./common.ts";
import {
  type DirectoryListReport,
  renderDirectories,
  renderStoreList,
  renderWhich,
  type StoreListReport,
  type WhichReport,
} from "./format.ts";

/** Registry commands read and write the registry file, whatever deployment a command would find. */
function refuseDeploymentFlags(values: Values, command: string): void {
  if (values.config !== undefined || values.store !== undefined) {
    throw new UsageError(`${command} works on your registry and does not use --config or --store.`);
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The state of the registry's engine after a change: starts it (cloning what is missing). */
function inRegistry<T>(io: Io, work: (engine: Engine) => Promise<T>): Promise<T> {
  return deploymentFromRegistry(io.env).then((loaded) => runEngine(loaded, io, work));
}

export async function storeCommand(args: readonly string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "add":
      return storeAdd(rest, io);
    case "list":
      return storeList(rest, io);
    case "use":
      return storeUse(rest, io);
    case "remove":
      return storeRemove(rest, io);
    case "which":
      return storeWhich(rest, io);
    default:
      throw new UsageError("Usage: silica store add|list|use|remove|which.");
  }
}

export async function directoryCommand(args: readonly string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "add":
      return directoryAdd(rest, io);
    case "list":
      return directoryList(rest, io);
    case "remove":
      return directoryRemove(rest, io);
    default:
      throw new UsageError("Usage: silica directory add|list|remove.");
  }
}

async function storeAdd(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    path: { type: "string" },
    remote: { type: "string" },
    branch: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  refuseDeploymentFlags(values, "store add");
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) throw new UsageError("store add needs one store id.");
  if (values.path !== undefined && values.remote !== undefined) {
    throw new UsageError("Give --path or --remote, not both.");
  }
  if (values.branch !== undefined && typeof values.remote !== "string") {
    throw new UsageError("--branch goes with --remote; a store from a directory has its own.");
  }
  const path = registryPath(io.env);
  const registry = await readRegistry(path);
  if (registry.stores.some((s) => s.id === id)) {
    throw new Error(`A store with the id '${id}' is already in the registry; remove it first.`);
  }
  const branch = typeof values.branch === "string" ? values.branch : undefined;
  let entry: StoreEntry;
  let from: string;
  if (typeof values.path === "string") {
    const dir = resolve(io.cwd, values.path);
    if (!(await isDirectory(dir))) throw new Error(`${dir} is not a directory.`);
    entry = { id, path: dir };
    from = dir;
  } else if (typeof values.remote === "string") {
    entry = { id, remote: values.remote, ...(branch !== undefined ? { branch } : {}) };
    from = values.remote;
  } else {
    const { listed, served } = await inRegistry(io, async (engine) => ({
      listed: engine.listed().find((l) => l.id === id),
      served: engine.stores().find((s) => s.id === id && s.origin === "directory"),
    }));
    if (served !== undefined) {
      throw new Error(
        `The store '${id}' is already served from a directory that clones what it lists. ` +
          `To keep it for good, add it with --remote.`,
      );
    }
    if (listed === undefined) {
      throw new Error(
        `No directory in your registry lists a store '${id}'. Give --path or --remote, or ` +
          `add a directory that lists it ('silica directory add <remote>').`,
      );
    }
    if (!allowLocalRemotes(io) && !isHttpsRemote(listed.remote)) {
      throw new Error(
        `The directory lists '${id}' at ${listed.remote}, which is not an https URL. ` +
          `Add it yourself with --remote if you trust it.`,
      );
    }
    entry = {
      id,
      remote: listed.remote,
      ...(listed.branch !== undefined ? { branch: listed.branch } : {}),
    };
    from = oneLine(`${listed.remote} (listed by a directory; access: ${listed.access})`);
  }
  await writeRegistry(path, withStore(registry, entry));
  const status = await inRegistry(io, async (engine) => engine.stores().find((s) => s.id === id));
  const report = {
    id,
    from,
    state: status?.state ?? "unreachable",
    ...(status?.refreshError !== undefined ? { error: status.refreshError } : {}),
  };
  print(io, values, report, () =>
    report.state === "available"
      ? `Added store '${id}' from ${from}; it is available.\n`
      : `Added store '${id}' from ${from}, but it is unreachable: ${oneLine(report.error ?? "unknown reason")}\n`,
  );
  return report.state === "available" ? EXIT.ok : EXIT.failed;
}

async function storeUse(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  refuseDeploymentFlags(values, "store use");
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) throw new UsageError("store use needs one store id.");
  const path = registryPath(io.env);
  await writeRegistry(path, withActive(await readRegistry(path), id));
  print(io, values, { active: id }, () => `Store '${id}' is now your default.\n`);
  return EXIT.ok;
}

async function storeRemove(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  refuseDeploymentFlags(values, "store remove");
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) {
    throw new UsageError("store remove needs one store id.");
  }
  const path = registryPath(io.env);
  await writeRegistry(path, withoutStore(await readRegistry(path), id));
  print(
    io,
    values,
    { removed: id },
    () =>
      `Removed store '${id}' from your registry. Its files and clone were left where they are.\n`,
  );
  return EXIT.ok;
}

async function storeWhich(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("store which takes no arguments.");
  const report = await withEngine(values, io, async (engine, found): Promise<WhichReport> => {
    const stores = engine.stores().map((s) => s.id);
    const argument = typeof values.store === "string" ? values.store : undefined;
    const scope: Scope | undefined = resolveScope({
      ...(argument !== undefined ? { argument } : {}),
      ...found.defaults,
      stores,
    });
    const available = engine
      .stores()
      .filter((s) => s.state === "available")
      .map((s) => s.id);
    return scope
      ? { stores: scope.ids, source: scope.source, config: found.source }
      : { stores: available, source: "all-available", config: found.source };
  });
  print(io, values, report, () => renderWhich(report));
  return EXIT.ok;
}

async function storeList(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("store list takes no arguments.");
  if (values.store !== undefined) throw new UsageError("store list does not use --store.");
  const report = await withEngine(values, io, async (engine, found): Promise<StoreListReport> => {
    const stores: StoreStatus[] = engine.stores();
    const scope = resolveScope({ ...found.defaults, stores: stores.map((s) => s.id) });
    const listed: ListedStore[] = engine.listed();
    const clashes: Clash[] = engine.clashes();
    return {
      config: found.source,
      default: scope ? scope.ids : [],
      stores: stores.map((s) => ({ ...s, default: scope?.ids.includes(s.id) ?? false })),
      listed,
      clashes,
    };
  });
  print(io, values, report, () => renderStoreList(report));
  return EXIT.ok;
}

async function directoryAdd(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    branch: { type: "string" },
    "auto-clone": { type: "boolean" },
  });
  if (helped(values, io)) return EXIT.ok;
  refuseDeploymentFlags(values, "directory add");
  const [remote, ...extra] = positionals;
  if (remote === undefined || extra.length > 0) {
    throw new UsageError("directory add needs one remote.");
  }
  const branch = typeof values.branch === "string" ? values.branch : undefined;
  const path = registryPath(io.env);
  await writeRegistry(
    path,
    withDirectory(await readRegistry(path), {
      remote,
      ...(branch !== undefined ? { branch } : {}),
      autoClone: values["auto-clone"] === true,
    }),
  );
  const status = await inRegistry(io, async (engine) =>
    engine.directories().find((d) => d.remote === remote && d.branch === branch),
  );
  const report = { remote, ...(status ?? {}) };
  print(io, values, report, () =>
    status?.state === "available"
      ? `Added directory ${remote}: it lists ${status.entries} ${status.entries === 1 ? "store" : "stores"}.\n`
      : `Added directory ${remote}, but it is unreachable: ${oneLine(status?.problem ?? "unknown reason")}\n`,
  );
  return status?.state === "available" ? EXIT.ok : EXIT.failed;
}

async function directoryRemove(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { branch: { type: "string" } });
  if (helped(values, io)) return EXIT.ok;
  refuseDeploymentFlags(values, "directory remove");
  const [remote, ...extra] = positionals;
  if (remote === undefined || extra.length > 0) {
    throw new UsageError("directory remove needs one remote.");
  }
  const branch = typeof values.branch === "string" ? values.branch : undefined;
  const path = registryPath(io.env);
  await writeRegistry(path, withoutDirectory(await readRegistry(path), remote, branch));
  print(
    io,
    values,
    { removed: remote },
    () =>
      `Removed directory ${remote}. Stores you cloned from it stay in your registry; ` +
      `the rest of its entries are no longer listed.\n`,
  );
  return EXIT.ok;
}

async function directoryList(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("directory list takes no arguments.");
  if (values.store !== undefined) throw new UsageError("directory list does not use --store.");
  const report = await withEngine(
    values,
    io,
    async (engine, found): Promise<DirectoryListReport> => {
      const directories: DirectoryStatus[] = engine.directories();
      return { config: found.source, directories, listed: engine.listed() };
    },
  );
  print(io, values, report, () => renderDirectories(report));
  return EXIT.ok;
}
