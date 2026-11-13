// The `http` fetcher: public HTTPS pages, behind the allowlist and the SSRF guard.

import type { IncomingMessage } from "node:http";
import { type RequestOptions, request } from "node:https";
import type { LookupFunction } from "node:net";
import { rootCertificates } from "node:tls";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { FetchCtx, Fetched, Fetcher, FetchFailure, Probed, SourceRecipe } from "@silica/core";
import {
  type AddressPolicy,
  isPublicAddress,
  type ResolvedAddress,
  type Resolver,
  resolvePublic,
  systemResolver,
} from "./address.ts";
import {
  type AllowOptions,
  type Budget,
  budget,
  checkAllowed,
  contentRev,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  decodeText,
  failure,
  timedOut,
} from "./common.ts";
import { htmlToText } from "./html.ts";

export interface HttpFetcherOptions extends AllowOptions {
  /** Host name resolver. Default: the system resolver. */
  resolve?: Resolver;
  /** Which resolved addresses may be connected to. Default: public addresses only. */
  addressAllowed?: AddressPolicy;
  /** Extra trusted certificate authorities (PEM), added to Node's default roots. */
  ca?: readonly string[];
  /** Largest response body, in bytes, before and after decompression. Default 5 MiB. */
  maxBytes?: number;
  /** Most redirects followed. Default 5. */
  maxRedirects?: number;
  /** Longest one fetch may take, redirects included. Default 20 s. */
  timeoutMs?: number;
  /** Clock for deadlines, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Validators remembered per URL for conditional probes. */
const MAX_CACHE = 256;
const USER_AGENT = "silica-fetcher";

interface Validators {
  etag?: string;
  lastModified?: string;
  rev: string;
}

interface Body {
  bytes: Uint8Array;
  mediaType: string;
  charset: string;
  validators: Omit<Validators, "rev">;
}

/**
 * Fetches `https` URLs. Before every request, including each redirect, the URL must pass both
 * allowlists and every address its host resolves to must pass the address policy; the connection
 * then goes to that checked address. Only text media types are accepted. No credentials or
 * cookies are sent. The revision is a hash of the response body; `probe` makes a conditional
 * request when it has seen the URL before, and otherwise fetches.
 */
export class HttpFetcher implements Fetcher {
  readonly kind = "http" as const;
  readonly #options: HttpFetcherOptions;
  readonly #ca: string[] | undefined;
  readonly #validators = new Map<string, Validators>();

  constructor(options: HttpFetcherOptions) {
    this.#options = options;
    this.#ca =
      options.ca && options.ca.length > 0 ? [...rootCertificates, ...options.ca] : undefined;
  }

  async probe(src: SourceRecipe, ctx: FetchCtx): Promise<Probed | FetchFailure> {
    const result = await this.#get(src, ctx, true);
    if (!result.ok) return result;
    return { ok: true, rev: "rev" in result ? result.rev : this.#remember(src, result.body) };
  }

  async fetch(src: SourceRecipe, ctx: FetchCtx): Promise<Fetched | FetchFailure> {
    const result = await this.#get(src, ctx, false);
    if (!result.ok) return result;
    if (!("body" in result)) return failure("unreachable", "unexpected not-modified response");
    const { bytes, mediaType, charset } = result.body;
    const raw = decodeText(bytes, charset);
    if (raw === undefined) {
      return failure("unsupported-media-type", `the body is not valid ${charset} text`);
    }
    const rev = this.#remember(src, result.body);
    return isHtml(mediaType)
      ? { ok: true, rev, text: htmlToText(raw), mediaType: "text/markdown" }
      : { ok: true, rev, text: raw, mediaType };
  }

  #remember(src: SourceRecipe, body: Body): string {
    const rev = contentRev(body.bytes);
    if (src.kind === "http") {
      this.#validators.delete(src.url);
      if (this.#validators.size >= MAX_CACHE) {
        const oldest = this.#validators.keys().next().value;
        if (oldest !== undefined) this.#validators.delete(oldest);
      }
      this.#validators.set(src.url, { ...body.validators, rev });
    }
    return rev;
  }

  async #get(
    src: SourceRecipe,
    ctx: FetchCtx,
    conditional: boolean,
  ): Promise<{ ok: true; body: Body } | { ok: true; rev: string } | FetchFailure> {
    if (src.kind !== "http") return failure("not-allowed", `not an http source: ${src.kind}`);
    const refused = checkAllowed(src, this.#options);
    if (refused) return refused;
    const time = budget(
      ctx,
      this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      this.#options.now ?? Date.now,
    );
    if (time.ms <= 0) return timedOut(time);

    const known = conditional ? this.#validators.get(src.url) : undefined;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), time.ms);
    try {
      const work = this.#follow(new URL(src.url), known, abort.signal, time);
      const expired = new Promise<FetchFailure>((done) =>
        abort.signal.addEventListener("abort", () => done(timedOut(time)), { once: true }),
      );
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }

  async #follow(
    start: URL,
    known: Validators | undefined,
    signal: AbortSignal,
    time: Budget,
  ): Promise<{ ok: true; body: Body } | { ok: true; rev: string } | FetchFailure> {
    const maxRedirects = this.#options.maxRedirects ?? 5;
    let url = start;
    for (let hop = 0; ; hop++) {
      if (hop > 0) {
        const refused = checkAllowed({ kind: "http", url: url.href }, this.#options);
        if (refused)
          return failure("not-allowed", `redirected to a source that is not on the allowlist`);
      }
      const resolved = await resolvePublic(
        url.hostname,
        this.#options.resolve ?? systemResolver,
        this.#options.addressAllowed ?? isPublicAddress,
      );
      if (!resolved.ok) return resolved;

      const response = await this.#request(url, resolved.address, known, signal);
      if (!response.ok) return signal.aborted ? timedOut(time) : response;
      const res = response.res;
      const status = res.statusCode ?? 0;

      if (REDIRECTS.has(status)) {
        res.resume();
        const location = res.headers.location;
        if (location === undefined)
          return failure("unreachable", `HTTP ${status} without a location`);
        if (hop >= maxRedirects)
          return failure("unreachable", `more than ${maxRedirects} redirects`);
        try {
          url = new URL(location, url);
        } catch {
          return failure("unreachable", "the redirect location is not a URL");
        }
        // The allowlist check at the top of the next hop refuses anything but https.
        continue;
      }
      if (status === 304 && known) {
        res.resume();
        return { ok: true, rev: known.rev };
      }
      if (status === 404 || status === 410) {
        res.resume();
        return failure("not-found", `HTTP ${status}`);
      }
      if (status !== 200) {
        res.resume();
        return failure("unreachable", `HTTP ${status}`);
      }
      const body = await this.#body(res);
      return body.ok || !signal.aborted ? body : timedOut(time);
    }
  }

  #request(
    url: URL,
    address: ResolvedAddress,
    known: Validators | undefined,
    signal: AbortSignal,
  ): Promise<{ ok: true; res: IncomingMessage } | FetchFailure> {
    const headers: Record<string, string> = {
      accept: "text/html, text/markdown, text/plain;q=0.9, application/json;q=0.9, */*;q=0.1",
      "accept-encoding": "gzip, deflate, br",
      "user-agent": USER_AGENT,
    };
    if (known?.etag !== undefined) headers["if-none-match"] = known.etag;
    if (known?.lastModified !== undefined) headers["if-modified-since"] = known.lastModified;
    // Connect to the address that was checked, whatever the host name resolves to now.
    const lookup: LookupFunction = (_host, options, done) => {
      if (options.all) done(null, [address]);
      else done(null, address.address, address.family);
    };
    const options: RequestOptions = {
      protocol: "https:",
      hostname: url.hostname,
      port: url.port === "" ? 443 : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers,
      lookup,
      family: address.family,
      agent: false,
      signal,
      ...(this.#ca ? { ca: this.#ca } : {}),
    };
    return new Promise((done) => {
      const req = request(options, (res) => done({ ok: true, res }));
      req.on("error", (e) => done(failure("unreachable", `request failed: ${e.message}`)));
      req.end();
    });
  }

  async #body(res: IncomingMessage): Promise<{ ok: true; body: Body } | FetchFailure> {
    const max = this.#options.maxBytes ?? DEFAULT_MAX_BYTES;
    const type = parseContentType(res.headers["content-type"]);
    if (!type || !isTextType(type.mediaType)) {
      res.resume();
      return failure(
        "unsupported-media-type",
        `not a text media type: ${type?.mediaType ?? "none"}`,
      );
    }
    const declared = Number(res.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
      res.destroy();
      return failure("too-large", `the response is larger than ${max} bytes`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of res) {
        size += (chunk as Buffer).length;
        if (size > max) {
          res.destroy();
          return failure("too-large", `the response is larger than ${max} bytes`);
        }
        chunks.push(chunk as Buffer);
      }
    } catch (e) {
      return failure("unreachable", `the response was interrupted: ${(e as Error).message}`);
    }
    const decoded = decompress(Buffer.concat(chunks), res.headers["content-encoding"], max);
    if (!decoded.ok) return decoded;
    const etag = res.headers.etag;
    const lastModified = res.headers["last-modified"];
    return {
      ok: true,
      body: {
        bytes: decoded.bytes,
        mediaType: type.mediaType,
        charset: type.charset,
        validators: {
          ...(etag !== undefined ? { etag } : {}),
          ...(lastModified !== undefined ? { lastModified } : {}),
        },
      },
    };
  }
}

function decompress(
  bytes: Buffer,
  encoding: string | undefined,
  max: number,
): { ok: true; bytes: Uint8Array } | FetchFailure {
  const coding = (encoding ?? "identity").trim().toLowerCase();
  const options = { maxOutputLength: max };
  try {
    switch (coding) {
      case "identity":
      case "":
        return { ok: true, bytes };
      case "gzip":
      case "x-gzip":
        return { ok: true, bytes: gunzipSync(bytes, options) };
      case "deflate":
        return { ok: true, bytes: inflateSync(bytes, options) };
      case "br":
        return { ok: true, bytes: brotliDecompressSync(bytes, options) };
      default:
        return failure("unsupported-media-type", `unsupported content encoding: ${coding}`);
    }
  } catch (e) {
    return e instanceof RangeError
      ? failure("too-large", `the decompressed response is larger than ${max} bytes`)
      : failure("unreachable", "the response could not be decompressed");
  }
}

function parseContentType(
  header: string | undefined,
): { mediaType: string; charset: string } | undefined {
  if (header === undefined) return undefined;
  const [type = "", ...params] = header.split(";");
  const mediaType = type.trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)) return undefined;
  let charset = "utf-8";
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq !== -1 && p.slice(0, eq).trim().toLowerCase() === "charset") {
      charset = p
        .slice(eq + 1)
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .toLowerCase();
    }
  }
  return { mediaType, charset };
}

/** Text media types: `text/*`, and JSON, XML and YAML under `application/`. */
export function isTextType(mediaType: string): boolean {
  if (mediaType.startsWith("text/")) return true;
  const [top, sub = ""] = mediaType.split("/");
  if (top !== "application") return false;
  return (
    ["json", "xml", "yaml", "x-yaml", "xhtml+xml"].includes(sub) ||
    sub.endsWith("+json") ||
    sub.endsWith("+xml")
  );
}

function isHtml(mediaType: string): boolean {
  return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}
