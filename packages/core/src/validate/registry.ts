// Runtime validators for the user registry (`registry.yaml`) and the project file (`.silica.yaml`).
// Both are operator-controlled, so unknown keys are errors, as in the deployment config.

import type { ProjectFile, RegistryFile } from "../config.ts";
import { checkDirectoryEntry, checkStoreEntry } from "./config.ts";
import {
  type Ctx,
  join,
  knownKeys,
  listOf,
  obj,
  opt,
  reportDuplicates,
  run,
  storeId,
  type Validation,
} from "./kit.ts";

function checkRegistry(ctx: Ctx, v: unknown, path: string): RegistryFile | undefined {
  // An empty file is an empty registry.
  const o = v === null ? {} : obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["active", "stores", "directories"], "error");
  const before = ctx.errors.length;
  const active = opt(ctx, o, "active", path, storeId);
  const stores = opt(ctx, o, "stores", path, listOf(checkStoreEntry), []);
  const directories = opt(ctx, o, "directories", path, listOf(checkDirectoryEntry), []);
  if (ctx.errors.length > before) return undefined;
  reportDuplicates(ctx, stores.value, join(path, "stores"), "id", "store id");
  const seen = new Set<string>();
  directories.value.forEach((d, i) => {
    const key = `${d.remote}\n${d.branch ?? ""}`;
    if (seen.has(key)) {
      ctx.error(join(path, "directories", i), "this directory is listed twice");
    }
    seen.add(key);
  });
  if (active.value !== undefined && !stores.value.some((s) => s.id === active.value)) {
    ctx.error(join(path, "active"), `store ${JSON.stringify(active.value)} is not in stores`);
  }
  if (ctx.errors.length > before) return undefined;
  const out: RegistryFile = { stores: stores.value, directories: directories.value };
  if (active.value !== undefined) out.active = active.value;
  return out;
}

/** Validates `registry.yaml`. */
export function validateRegistry(value: unknown, path = ""): Validation<RegistryFile> {
  return run(value, path, checkRegistry);
}

function checkProject(ctx: Ctx, v: unknown, path: string): ProjectFile | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["store", "stores"], "error");
  const before = ctx.errors.length;
  const one = opt(ctx, o, "store", path, storeId);
  const many = opt(ctx, o, "stores", path, listOf(storeId));
  if (ctx.errors.length > before) return undefined;
  if (one.value !== undefined && many.value !== undefined) {
    return ctx.error(path, "give 'store' or 'stores', not both");
  }
  const stores = one.value !== undefined ? [one.value] : many.value;
  if (stores === undefined || stores.length === 0) {
    return ctx.error(path, "must name at least one store ('store' or 'stores')");
  }
  const unique = new Set(stores);
  if (unique.size !== stores.length) return ctx.error(join(path, "stores"), "lists a store twice");
  return { stores };
}

/** Validates `.silica.yaml`. */
export function validateProjectFile(value: unknown, path = ""): Validation<ProjectFile> {
  return run(value, path, checkProject);
}
