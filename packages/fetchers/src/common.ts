// Shared pieces of the fetchers: failures, the allowlist gate, time limits and text decoding.

import { createHash } from "node:crypto";
import type {
  AllowRule,
  FetchCtx,
  FetchFailure,
  FetchFailureReason,
  SourceRecipe,
} from "@castellotti/core";
import { isSourcePermitted } from "@castellotti/core";

/** Largest source a fetcher returns (5 MiB). */
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** Most files a listing returns. */
export const MAX_LISTED = 5000;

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

/**
 * Runs `work` within a time budget. Its signal aborts when the budget runs out, and the result is
 * then the timeout failure, whatever `work` returns afterwards.
 */
export async function withinBudget<T>(
  time: Budget,
  work: (signal: AbortSignal) => Promise<T | FetchFailure>,
): Promise<T | FetchFailure> {
  if (time.ms <= 0) return timedOut(time);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), time.ms);
  const expired = new Promise<FetchFailure>((done) =>
    abort.signal.addEventListener("abort", () => done(timedOut(time)), { once: true }),
  );
  try {
    const result = await Promise.race([work(abort.signal), expired]);
    return abort.signal.aborted ? timedOut(time) : result;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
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
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  // Checked after decoding: UTF-16 text has zero bytes, but no NUL characters.
  return text.includes("\u0000") ? undefined : text;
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
