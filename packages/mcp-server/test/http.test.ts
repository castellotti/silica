import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, loadDeploymentConfig } from "@castellotti/runtime";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  HttpConfigError,
  type HttpOptions,
  type HttpService,
  jsonLogger,
  startSilicaHttp,
  tokenMatcher,
} from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const A = "services/service-a";
const TOKEN = "alpha-token-0123456789";
const OTHER = "bravo-token-9876543210";

let root: string;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function deploy(mode = "disabled"): Promise<Engine> {
  root = await mkdtemp(join(tmpdir(), "silica-http-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  const config = join(store, ".silica/config.yaml");
  await writeFile(
    config,
    (await readFile(config, "utf8")).replace("mode: disabled", `mode: ${mode}`),
  );
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const engine = await Engine.start({
    ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  closers.push(async () => {
    await engine.settled();
    engine.close();
  });
  return engine;
}

async function serve(
  engine: Engine,
  options: Partial<HttpOptions> = {},
): Promise<{ service: HttpService; base: string }> {
  const service = await startSilicaHttp(engine, {
    bind: "127.0.0.1",
    port: 0,
    tokens: [
      { label: "alice", token: TOKEN },
      { label: "bob", token: OTHER },
    ],
    ...options,
  });
  closers.unshift(() => service.close());
  return { service, base: service.url.replace(/\/mcp$/, "") };
}

async function connect(url: string, token?: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(transport);
  closers.unshift(() => client.close());
  return client;
}

const rpc = (id: number, method: string, params: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

describe("startup", () => {
  it("refuses a non-loopback address without a token", async () => {
    const engine = await deploy();
    await expect(startSilicaHttp(engine, { bind: "0.0.0.0", port: 0 })).rejects.toThrow(
      HttpConfigError,
    );
    await expect(startSilicaHttp(engine, { bind: "0.0.0.0", port: 0, tokens: [] })).rejects.toThrow(
      /without a token/,
    );
  });

  it("serves a loopback address without a token, and a non-loopback one with a token", async () => {
    const engine = await deploy();
    const open = await serve(engine, { tokens: [] });
    const client = await connect(open.service.url);
    expect((await client.listTools()).tools).toHaveLength(4);
    const wide = await serve(engine, { bind: "0.0.0.0", tokens: [{ label: "a", token: TOKEN }] });
    expect(wide.service.port).toBeGreaterThan(0);
  });

  it("refuses a token that is too short", async () => {
    const engine = await deploy();
    await expect(
      startSilicaHttp(engine, {
        bind: "127.0.0.1",
        port: 0,
        tokens: [{ label: "a", token: "short" }],
      }),
    ).rejects.toThrow(/shorter/);
  });
});

describe("authentication", () => {
  it("rejects a missing, a wrong and a malformed token with 401", async () => {
    const { service } = await serve(await deploy());
    const body = rpc(1, "tools/list", {});
    const post = (authorization?: string) =>
      fetch(service.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(authorization ? { authorization } : {}),
        },
        body,
      });
    for (const header of [
      undefined,
      "Bearer wrong-token-0123456789",
      "Basic abc",
      TOKEN,
      "Bearer ",
    ]) {
      const r = await post(header);
      expect(r.status, String(header)).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain("Bearer");
      expect(await r.text()).not.toContain(TOKEN);
    }
  });

  it("serves a caller with a valid token, and /healthz without one", async () => {
    const { service, base } = await serve(await deploy());
    const client = await connect(service.url, TOKEN);
    const call = await client.callTool({ name: "silica_status", arguments: {} });
    expect(call.structuredContent).toMatchObject({ stores: [{ id: "main" }] });
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/healthz`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/nowhere`)).status).toBe(404);
  });

  it("compares tokens without stopping at the first difference", () => {
    const match = tokenMatcher([
      { label: "alice", token: TOKEN },
      { label: "bob", token: OTHER },
    ]);
    expect(match(TOKEN)).toBe("alice");
    expect(match(OTHER)).toBe("bob");
    expect(match(`${TOKEN}x`)).toBeUndefined();
    expect(match("")).toBeUndefined();
  });

  it("serves a 2025-era client that opens with initialize", async () => {
    const { service } = await serve(await deploy());
    const r = await fetch(service.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
      },
      body: rpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "old", version: "1" },
      }),
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("silica");
  });
});

describe("the label", () => {
  it("passes the token's label to submit as the contributor, never one from input", async () => {
    const engine = await deploy("recipe");
    const seen: Array<string | undefined> = [];
    const submit = engine.submit.bind(engine);
    engine.submit = async (request) => {
      seen.push(request.contributor);
      return submit(request);
    };
    const { service } = await serve(engine);
    const args = {
      target: A,
      title: "Build command copy",
      value: "npm run build",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
    };
    await (await connect(service.url, TOKEN)).callTool({ name: "silica_submit", arguments: args });
    await (await connect(service.url, OTHER)).callTool({
      name: "silica_submit",
      arguments: { ...args, contributor: "mallory" },
    });
    expect(seen).toEqual(["alice", "bob"]);
  });

  it("labels no one when no token is configured", async () => {
    const engine = await deploy("recipe");
    const seen: Array<string | undefined> = [];
    const submit = engine.submit.bind(engine);
    engine.submit = async (request) => {
      seen.push(request.contributor);
      return submit(request);
    };
    const { service } = await serve(engine, { tokens: [] });
    await (await connect(service.url)).callTool({
      name: "silica_submit",
      arguments: {
        target: A,
        title: "Build command copy",
        value: "npm run build",
        source: { kind: "file", path: "snapshots/service-a/README.markdown" },
      },
    });
    expect(seen).toEqual([undefined]);
  });
});

describe("limits", () => {
  const post = (url: string, body: string, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
        ...headers,
      },
      body,
    });

  it("rejects a browser Origin that is not allowed, and allows a listed one", async () => {
    const { service } = await serve(await deploy(), { allowedOrigins: ["agents.example.com"] });
    const body = rpc(1, "tools/list", {});
    expect((await post(service.url, body, { origin: "https://evil.example.net" })).status).toBe(
      403,
    );
    expect((await post(service.url, body, { origin: "null" })).status).toBe(403);
    expect(
      (await post(service.url, body, { origin: "https://agents.example.com" })).status,
    ).not.toBe(403);
  });

  it("rejects a request body over the limit with 413", async () => {
    const { service } = await serve(await deploy(), { maxBodyBytes: 2_000 });
    const r = await post(
      service.url,
      rpc(1, "tools/call", { name: "silica_lookup", arguments: { query: "x".repeat(5_000) } }),
    );
    expect(r.status).toBe(413);
  });

  it("answers 503 with Retry-After when too many calls are in flight", async () => {
    const engine = await deploy();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup = engine.lookupAny.bind(engine);
    engine.lookupAny = async (request, deadline) => {
      await gate;
      return lookup(request, deadline);
    };
    const { service } = await serve(engine, { maxConcurrent: 1 });
    const call = rpc(1, "tools/call", {
      name: "silica_lookup",
      arguments: { query: "service-a port" },
    });
    const first = post(service.url, call);
    await new Promise((r) => setTimeout(r, 100));
    const busy = await post(service.url, call);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
    release();
    expect((await first).status).toBe(200);
    // And the slot is free again.
    expect((await post(service.url, call)).status).toBe(200);
  });

  it("serves many calls at once", async () => {
    const { service } = await serve(await deploy());
    const clients = await Promise.all(Array.from({ length: 6 }, () => connect(service.url, TOKEN)));
    const answers = await Promise.all(
      clients.map((c) =>
        c.callTool({ name: "silica_lookup", arguments: { query: "service-a port" } }),
      ),
    );
    for (const a of answers) {
      expect((a.structuredContent as { facts: unknown[] }).facts.length).toBeGreaterThan(0);
    }
  });
});

describe("deadline", () => {
  it("answers with a labelled deadline result instead of dropping the connection", async () => {
    const engine = await deploy();
    engine.verify = () => new Promise(() => undefined);
    const { service } = await serve(engine, { deadlineMs: 50, graceMs: 50 });
    const client = await connect(service.url, TOKEN);
    const started = Date.now();
    const r = await client.callTool({ name: "silica_verify", arguments: { keys: [`${A}#port`] } });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(r.isError).toBe(true);
    expect((r.content as Array<{ text: string }>)[0]?.text).toMatch(/^Deadline:/);
  });

  it("hands the deadline to the engine", async () => {
    const engine = await deploy();
    const seen: Array<number | undefined> = [];
    const lookup = engine.lookupAny.bind(engine);
    engine.lookupAny = async (request, deadline) => {
      seen.push(deadline);
      return lookup(request, deadline);
    };
    const { service } = await serve(engine, { deadlineMs: 12_345 });
    await (await connect(service.url, TOKEN)).callTool({
      name: "silica_lookup",
      arguments: { query: "service-a port" },
    });
    expect(seen).toEqual([12_345]);
  });
});

describe("logs", () => {
  it("record what happened and how long, and nothing that was asked or by whom", async () => {
    const lines: string[] = [];
    const engine = await deploy();
    const { service } = await serve(engine, { log: jsonLogger((l) => lines.push(l)) });
    const client = await connect(service.url, TOKEN);
    await client.callTool({
      name: "silica_lookup",
      arguments: { query: "zebra migration patterns" },
    });
    await fetch(`${service.url}x`);
    await service.close();
    const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      records.some((r) => r.event === "tool" && r.name === "silica_lookup" && r.outcome === "ok"),
    ).toBe(true);
    expect(records.some((r) => r.event === "http" && r.outcome === "401")).toBe(false);
    expect(records.some((r) => r.event === "http" && r.name === "other")).toBe(true);
    const text = lines.join("\n");
    for (const secret of ["zebra", TOKEN, "alice", "127.0.0.1"]) expect(text).not.toContain(secret);
    for (const r of records) expect(r.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("suppresses a record the privacy validator rejects", () => {
    const lines: string[] = [];
    const log = jsonLogger(
      (l) => lines.push(l),
      () => new Date("2026-11-15T10:20:30Z"),
    );
    log({ event: "tool", name: "silica_lookup", outcome: "ok", ms: 3 });
    log({ event: "tool", name: "x", outcome: "a@example.com" });
    expect(JSON.parse(lines[0] as string)).toMatchObject({ day: "2026-11-15", ms: 3 });
    expect(JSON.parse(lines[1] as string)).toEqual({ day: "2026-11-15", event: "log-suppressed" });
  });
});
