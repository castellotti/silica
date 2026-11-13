// Shared pieces of the fetchers: failures, the allowlist gate, time limits and text decoding.

import { createHash } from "node:crypto";
import type {
  AllowRule,
  FetchCtx,
  FetchFailure,
  FetchFailureReason,
  SourceRecipe,
} from "@silica/core";
import { isSourcePermitted } from "@silica/core";

/** Largest source a fetcher returns (5 MiB). */
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** Longest a single fetch may take, whatever the caller's deadline (20 s). */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** The allowlists a fetcher checks before any I/O. */
export interface AllowOptions {
  /** The store's `sources.allow`. */
  allow: readonly AllowRule[];
  /** The deployment's `egress.allow`, if it sets one. */
  egress?: readonly AllowRule[];
}

export function failure(reason: FetchFailureReason, detail: string): FetchFailure {
  return { ok: false, reason, detail };
}

/** `not-allowed` unless both allowlists permit the recipe. Checked before any I/O. */
export function checkAllowed(
  recipe: SourceRecipe,
  options: AllowOptions,
): FetchFailure | undefined {
  return isSourcePermitted(recipe, options.allow, options.egress)
    ? undefined
    : failure("not-allowed", "the source is not on the allowlist");
}

/** A time budget: the smaller of the caller's deadline and the fetcher's own limit. */
export interface Budget {
  /** Milliseconds left; at most the fetcher's limit. */
  readonly ms: number;
  /** Whether the caller's deadline, rather than the fetcher's limit, sets the budget. */
  readonly byDeadline: boolean;
}

export function budget(ctx: FetchCtx, limitMs: number, now: () => number): Budget {
  const left = ctx.deadline.expiresAt - now();
  return left <= limitMs
    ? { ms: Math.max(0, left), byDeadline: true }
    : { ms: limitMs, byDeadline: false };
}

/** The failure for running out of time: `deadline` if the caller's deadline was the limit. */
export function timedOut(b: Budget): FetchFailure {
  return b.byDeadline
    ? failure("deadline", "the deadline passed while the source was being fetched")
    : failure("unreachable", `the source did not respond within ${b.ms} ms`);
}

/** `sha256:<hex>` of some bytes: the revision of a source without a better one. */
export function contentRev(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Decodes UTF-8 text, or undefined for bytes that are not valid UTF-8 or that contain a NUL
 * (binary data). A leading byte order mark is removed.
 */
export function decodeText(bytes: Uint8Array, encoding = "utf-8"): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Media type from a file name, for file and git sources. */
export function mediaTypeOf(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 || path.lastIndexOf("/") > dot ? "" : path.slice(dot + 1).toLowerCase();
  switch (ext) {
    case "md":
    case "markdown":
      return "text/markdown";
    case "json":
      return "application/json";
    case "yaml":
    case "yml":
      return "application/yaml";
    case "html":
    case "htm":
      return "text/html";
    default:
      return "text/plain";
  }
}
