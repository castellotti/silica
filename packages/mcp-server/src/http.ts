// The networked service: stateless Streamable HTTP, a bearer token per caller, and limits. A small
// `node:http` adapter around the SDK's web-standard handler, so the checks that matter here
// (token, Origin, size, concurrency) are ours and in one place.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import type { Engine } from "@silica/runtime";
import type { Logger } from "./log.ts";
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
  if (tokens.length === 0 && !isLoopback(options.bind)) {
    throw new HttpConfigError(
      `Refusing to listen on ${options.bind} without a token: anyone who can reach it could use it. ` +
        "Configure server.tokens, or bind to a loopback address.",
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

  async function mcp(req: IncomingMessage, res: ServerResponse, label: string | undefined) {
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
      const rejected =
        (loopback
          ? hostHeaderValidationResponse(new Request(url, { headers }), allowedHosts)
          : undefined) ?? originValidationResponse(new Request(url, { headers }), origins);
      if (rejected !== undefined) return await send(res, rejected);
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
    const route = path === "/mcp" ? "/mcp" : path === "/healthz" ? "/healthz" : "other";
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
      if (route !== "/mcp") return reply(res, 404, { error: "Not found." });
      let label: string | undefined;
      if (tokens.length > 0) {
        const given = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
        label = given?.[1] !== undefined ? match(given[1]) : undefined;
        if (label === undefined) {
          return reply(
            res,
            401,
            { error: "A valid bearer token is required." },
            {
              "www-authenticate": 'Bearer realm="silica"',
            },
          );
        }
      }
      await mcp(req, res, label);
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
