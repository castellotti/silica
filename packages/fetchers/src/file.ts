// The `file` fetcher: local files under the roots named by `file` allow rules.

import { constants, type Dirent } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type {
  AllowRule,
  FetchCtx,
  Fetched,
  Fetcher,
  FetchFailure,
  Listed,
  Probed,
  SourceRecipe,
} from "@castellotti/core";
import {
  type AllowOptions,
  budget,
  checkAllowed,
  contentRev,
  DEFAULT_MAX_BYTES,
  decodeText,
  failure,
  MAX_LISTED,
  mediaTypeOf,
  timedOut,
} from "./common.ts";

export interface FileFetcherOptions extends AllowOptions {
  /** Directory that relative paths (in recipes and in allow rules) are resolved against. */
  base: string;
  /** Largest file returned, in bytes. Default 5 MiB. */
  maxBytes?: number;
  /** Clock for deadlines, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
}

/** Deepest directory a listing enters. */
const MAX_DEPTH = 24;

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/**
 * Reads local files. A file must be permitted by the allowlists, and its real path (after
 * resolving symbolic links) must lie inside the real path of a `file` rule's root, so a link
 * cannot lead outside the configured roots. The revision is a hash of the file's bytes.
 */
export class FileFetcher implements Fetcher {
  readonly kind = "file" as const;
  readonly #options: FileFetcherOptions;

  constructor(options: FileFetcherOptions) {
    this.#options = options;
  }

  async probe(src: SourceRecipe, ctx: FetchCtx): Promise<Probed | FetchFailure> {
    const read = await this.#read(src, ctx);
    return read.ok ? { ok: true, rev: contentRev(read.bytes) } : read;
  }

  async fetch(src: SourceRecipe, ctx: FetchCtx): Promise<Fetched | FetchFailure> {
    const read = await this.#read(src, ctx);
    if (!read.ok) return read;
    const text = decodeText(read.bytes);
    if (text === undefined) return failure("unsupported-media-type", "the file is not UTF-8 text");
    // The media type follows the name the fact uses, not the name a link points to.
    return { ok: true, rev: contentRev(read.bytes), text, mediaType: mediaTypeOf(read.path) };
  }

  /**
   * The regular files under a directory, found without following symbolic links. A directory
   * named `.git` or `node_modules` is not entered.
   */
  async list(src: SourceRecipe, ctx: FetchCtx): Promise<Listed | FetchFailure> {
    if (src.kind !== "file") return failure("not-allowed", `not a file source: ${src.kind}`);
    const refused = checkAllowed(src, this.#options);
    if (refused) return refused;
    const time = budget(ctx, Number.POSITIVE_INFINITY, this.#options.now ?? Date.now);
    if (time.ms <= 0) return timedOut(time);
    const { base, allow, egress } = this.#options;
    let root: string;
    try {
      root = await realpath(isAbsolute(src.path) ? src.path : resolve(base, src.path));
    } catch {
      return failure("not-found", "the directory does not exist");
    }
    if (
      !(await insideRoots(root, allow, base)) ||
      (egress && !(await insideRoots(root, egress, base)))
    ) {
      return failure("not-allowed", "the directory's real path is outside the allowed roots");
    }
    const paths: string[] = [];
    let truncated = false;
    const started = Date.now();
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (depth === 0) throw e;
        truncated = true; // files may be missing
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (truncated || paths.length >= MAX_LISTED || time.ms - (Date.now() - started) <= 0) {
          truncated = true;
          return;
        }
        if (entry.isFile()) paths.push(prefix + entry.name);
        else if (
          entry.isDirectory() &&
          depth < MAX_DEPTH &&
          entry.name !== ".git" &&
          entry.name !== "node_modules"
        ) {
          await walk(join(dir, entry.name), `${prefix}${entry.name}/`, depth + 1);
        }
      }
    };
    try {
      await walk(root, "", 0);
    } catch {
      return failure("unreachable", "the directory could not be read");
    }
    paths.sort();
    return { ok: true, rev: contentRev(Buffer.from(paths.join("\n"))), paths, truncated };
  }

  async #read(
    src: SourceRecipe,
    ctx: FetchCtx,
  ): Promise<{ ok: true; bytes: Uint8Array; path: string } | FetchFailure> {
    if (src.kind !== "file") return failure("not-allowed", `not a file source: ${src.kind}`);
    const refused = checkAllowed(src, this.#options);
    if (refused) return refused;
    const time = budget(ctx, Number.POSITIVE_INFINITY, this.#options.now ?? Date.now);
    if (time.ms <= 0) return timedOut(time);

    const { base, allow, egress } = this.#options;
    let real: string;
    try {
      real = await realpath(isAbsolute(src.path) ? src.path : resolve(base, src.path));
    } catch {
      return failure("not-found", "the file does not exist");
    }
    if (
      !(await insideRoots(real, allow, base)) ||
      (egress && !(await insideRoots(real, egress, base)))
    ) {
      return failure("not-allowed", "the file's real path is outside the allowed roots");
    }

    const max = this.#options.maxBytes ?? DEFAULT_MAX_BYTES;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(real, OPEN_FLAGS);
      const stat = await handle.stat();
      if (!stat.isFile()) return failure("not-found", "the path is not a regular file");
      // Read to the end of the file, or one byte past the limit. The size from stat only sizes the
      // first buffer: the file may have grown since, and some file systems report 0.
      let buffer = Buffer.allocUnsafe(Math.min(max + 1, Math.max(stat.size + 1, 64 * 1024)));
      let length = 0;
      for (;;) {
        if (length === buffer.length) {
          if (length > max) break;
          const bigger = Buffer.allocUnsafe(Math.min(max + 1, buffer.length * 2));
          buffer.copy(bigger, 0, 0, length);
          buffer = bigger;
        }
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > max) return failure("too-large", `the file is larger than ${max} bytes`);
      return { ok: true, bytes: buffer.subarray(0, length), path: src.path };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === "ENOENT"
        ? failure("not-found", "the file does not exist")
        : failure("unreachable", `the file could not be read (${code ?? "error"})`);
    } finally {
      await handle?.close();
    }
  }
}

/** Whether `real` is inside the real path of one of the `file` rules' roots. */
async function insideRoots(
  real: string,
  rules: readonly AllowRule[],
  base: string,
): Promise<boolean> {
  for (const rule of rules) {
    if (rule.kind !== "file") continue;
    let root: string;
    try {
      root = await realpath(isAbsolute(rule.path) ? rule.path : resolve(base, rule.path));
    } catch {
      continue;
    }
    if (real === root || real.startsWith(root.endsWith(sep) ? root : root + sep)) return true;
  }
  return false;
}
