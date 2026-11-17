// The networked service: stateless Streamable HTTP, a bearer token per caller, and limits. A small
// `node:http` adapter around the SDK's web-standard handler, so the checks that matter here
// (token, Origin, size, concurrency) are ours and in one place.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { Engine } from "@castellotti/runtime";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import type { Logger } from "./log.ts";
import { createOAuthVerifier, type OAuthConfig, type OAuthOptions } from "./oauth.ts";
import { createSilicaServer, type SilicaServerOptions } from "./server.ts";

/** A caller's token and the label it stands for. */
export interface Token {
  label: string;
  token: string;
}

/** The shortest token accepted: a guessable token is no authentication. */
export const MIN_TOKEN_LENGTH = 16;
export const DEFAULT_MAX_BODY = 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT = 16;
/** How long the cached write settings (for the annotations) are used. */
const WRITES_TTL_MS = 30_000;

export class HttpConfigError extends Error {}

export interface HttpOptions extends Omit<SilicaServerOptions, "contributor" | "writes"> {
  /** Address to listen on. Anything but a loopback address needs at least one token. */
  bind: string;
  /** Port; 0 picks a free one. */
  port: number;
  /** Who may call. None: only a loopback address may be served, and no caller is labelled. */
  tokens?: readonly Token[];
  /** OAuth 2.1 resource-server mode: bearer JWTs from an external issuer, besides `tokens`. */
  oauth?: OAuthConfig;
  /** How the OAuth keys are fetched; tests replace them. */
  oauthOptions?: OAuthOptions;
  /** Hostnames (no scheme or port) a browser `Origin` may name, besides localhost. */
  allowedOrigins?: readonly string[];
  /** Most bytes of a request body (default 1 MiB). */
  maxBodyBytes?: number;
  /** Most `/mcp` requests served at once; the next gets 503 (default 16). */
  maxConcurrent?: number;
  log?: Logger;
}

export interface HttpService {
  /** Where `/mcp` is served, e.g. `http://127.0.0.1:8787/mcp`. */
  url: string;
  port: number;
  close(): Promise<void>;
}

const LOOPBACK = /^(localhost|\[?::1\]?|127(?:\.\d{1,3}){3})$/i;

export function isLoopback(host: string): boolean {
  return LOOPBACK.test(host);
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** The label of the token presented, in time that does not depend on how much of it is right. */
export function tokenMatcher(tokens: readonly Token[]): (presented: string) => string | undefined {
  const known = tokens.map((t) => ({ label: t.label, digest: digest(t.token) }));
  return (presented) => {
    const wanted = digest(presented);
    let found: string | undefined;
    for (const k of known) if (timingSafeEqual(wanted, k.digest)) found ??= k.label;
    return found;
  };
}

/** A 401 (or 403 for a missing scope) with the `WWW-Authenticate` challenge of RFC 6750 and RFC 9728. */
function challenge(
  res: ServerResponse,
  oauth: { metadataUrl: string; scope: string | undefined } | undefined,
  failure: "invalid_token" | "insufficient_scope" | undefined,
  scope: string | undefined,
): void {
  const params = ['realm="silica"'];
  if (failure !== undefined) params.push(`error="${failure}"`);
  if (oauth !== undefined) {
    const wanted = scope ?? oauth.scope;
    if (wanted !== undefined) params.push(`scope="${wanted}"`);
    params.push(`resource_metadata="${oauth.metadataUrl}"`);
  }
  const insufficient = failure === "insufficient_scope";
  reply(
    res,
    insufficient ? 403 : 401,
    {
      error: insufficient
        ? "The token lacks a scope this service needs."
        : "A valid bearer token is required.",
    },
    { "www-authenticate": `Bearer ${params.join(", ")}` },
  );
}

function reply(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

class TooLarge extends Error {}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new TooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  return headers;
}

/**
 * Starts the HTTP service and resolves once it is listening. Refuses a non-loopback address
 * without a token, and a token that is too short.
 */
export async function startSilicaHttp(engine: Engine, options: HttpOptions): Promise<HttpService> {
  const tokens = options.tokens ?? [];
  const oauth =
    options.oauth !== undefined
      ? createOAuthVerifier(options.oauth, options.oauthOptions)
      : undefined;
  const authenticated = tokens.length > 0 || oauth !== undefined;
  if (!authenticated && !isLoopback(options.bind)) {
    throw new HttpConfigError(
      `Refusing to listen on ${options.bind} without a token: anyone who can reach it could use it. ` +
        "Configure server.tokens or server.oauth, or bind to a loopback address.",
    );
  }
  for (const t of tokens) {
    if (/\s/.test(t.token)) {
      throw new HttpConfigError(`The token for "${t.label}" contains whitespace.`);
    }
    if (t.token.length < MIN_TOKEN_LENGTH) {
      throw new HttpConfigError(
        `The token for "${t.label}" is shorter than ${MIN_TOKEN_LENGTH} characters.`,
      );
    }
  }
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const match = tokenMatcher(tokens);
  const staticLabels = new Set(tokens.map((t) => t.label));
  const loopback = isLoopback(options.bind);
  const origins = [...localhostAllowedOrigins(), ...(options.allowedOrigins ?? [])];
  const log = options.log;

  // Whether any store may be written is asked of the engine now and then, not on every request.
  let writes: { at: number; value: Promise<boolean> } | undefined;
  const writesNow = (): Promise<boolean> => {
    const now = Date.now();
    if (writes === undefined || now - writes.at > WRITES_TTL_MS) {
      writes = {
        at: now,
        value: engine
          .writePolicies()
          .then((p) => p.some((x) => x.policy.mode !== "disabled"))
          .catch(() => {
            writes = undefined;
            return true;
          }),
      };
    }
    return writes.value;
  };

  const handler = createMcpHandler(
    async () =>
      createSilicaServer(engine, {
        ...options,
        writes: await writesNow(),
        contributor: (ctx) => ctx.http?.authInfo?.clientId,
      }),
    {
      legacy: "stateless",
      maxRequestBodySize: maxBody,
      onerror: () => undefined,
    },
  );

  // Host names the bind address may be reached by (DNS rebinding), besides localhost.
  const allowedHosts = [...localhostAllowedHostnames(), options.bind.replace(/^\[|\]$/g, "")];
  let active = 0;

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    if (active >= maxConcurrent) {
      return reply(
        res,
        503,
        { error: "The service is busy; try again shortly." },
        {
          "retry-after": "1",
        },
      );
    }
    active++;
    try {
      // The Host and Origin are checked before any body is read. The URL does not take the Host
      // header, which a client controls.
      const url = `http://localhost${req.url ?? "/"}`;
      const headers = headersOf(req);
      const probe = new Request(url, { headers });
      const rejected =
        (loopback ? hostHeaderValidationResponse(probe, allowedHosts) : undefined) ??
        originValidationResponse(probe, origins);
      if (rejected !== undefined) return await send(res, rejected);
      let label: string | undefined;
      if (authenticated) {
        const header = req.headers.authorization;
        const presented = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
        label = presented !== undefined ? match(presented) : undefined;
        if (label === undefined) {
          let failure: "invalid_token" | "insufficient_scope" | undefined;
          let scope: string | undefined;
          if (oauth !== undefined && presented !== undefined) {
            const result = await oauth.verify(presented);
            if (result.ok) {
              // A person's label never doubles as a static token's: that would credit them as it.
              // An unlabelled caller is "" here, so it is told apart from "not authenticated".
              label = staticLabels.has(result.label ?? "") ? `oauth-${result.label}` : result.label;
              label ??= "";
            } else if (result.reason === "unavailable") {
              return reply(
                res,
                503,
                { error: "The sign-in service could not be reached; try again shortly." },
                { "retry-after": "10" },
              );
            } else {
              failure = result.reason;
              if (result.reason === "insufficient_scope") scope = result.scope;
            }
          } else if (header !== undefined) {
            failure = "invalid_token";
          }
          if (label === undefined) return challenge(res, oauth, failure, scope);
        }
      }
      if (label === "") label = undefined;
      let body: Buffer | undefined;
      if (req.method === "POST") {
        try {
          body = await readBody(req, maxBody);
        } catch (e) {
          if (e instanceof TooLarge) {
            return reply(
              res,
              413,
              { error: `The request is larger than ${maxBody} bytes.` },
              { connection: "close" },
            );
          }
          throw e;
        }
      }
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) abort.abort();
      });
      const request = new Request(url, {
        method: req.method ?? "GET",
        headers,
        signal: abort.signal,
        ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
      });
      const response = await handler.fetch(request, {
        ...(label !== undefined ? { authInfo: { token: "", clientId: label, scopes: [] } } : {}),
      });
      await send(res, response);
    } finally {
      active--;
    }
  }

  async function send(res: ServerResponse, response: Response): Promise<void> {
    // The client may have gone while the handler worked: no close event will come again.
    if (res.closed) return void response.body?.cancel().catch(() => undefined);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body === null) return void res.end();
    const stream = Readable.fromWeb(response.body as never);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    await new Promise<void>((done) => res.once("close", () => done()));
  }

  const server: Server = createServer((req, res) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0];
    const route =
      path === "/mcp"
        ? "/mcp"
        : path === "/healthz"
          ? "/healthz"
          : oauth?.metadataPaths.includes(path as string)
            ? "/metadata"
            : "other";
    res.on("close", () =>
      log?.({
        event: "http",
        name: route,
        outcome: res.headersSent ? String(res.statusCode) : "aborted",
        ms: Date.now() - started,
      }),
    );
    void (async () => {
      if (route === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return reply(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
        }
        return reply(res, 200, { ok: true });
      }
      if (route === "/metadata" && oauth !== undefined) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return reply(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
        }
        return reply(res, 200, oauth.metadata, {
          "cache-control": "public, max-age=300",
          "access-control-allow-origin": "*",
        });
      }
      if (route !== "/mcp") return reply(res, 404, { error: "Not found." });
      await mcp(req, res);
    })().catch(() => {
      if (!res.headersSent) reply(res, 500, { error: "The service could not answer." });
      else res.destroy();
    });
  });
  // A request in flight is bounded by the call's deadline; a client that stalls is not kept.
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.bind, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const host = options.bind.includes(":") ? `[${options.bind}]` : options.bind;
  log?.({ event: "start", name: "http" });
  return {
    url: `http://${host}:${port}/mcp`,
    port,
    close: async () => {
      await handler.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      log?.({ event: "stop", name: "http" });
    },
  };
}
