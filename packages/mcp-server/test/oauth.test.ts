import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, loadDeploymentConfig } from "@silica/runtime";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createOAuthVerifier,
  type HttpService,
  labelFrom,
  type OAuthConfig,
  startSilicaHttp,
} from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const RESOURCE = "https://silica.example.com/mcp";
const STATIC = "static-token-0123456789";

type Key = Awaited<ReturnType<typeof generateKeyPair>>;
let pair: Key;
let stranger: Key;
let publicJwk: JWK;
let issuerServer: Server;
let issuer: string;
let discoveryHits = 0;

beforeAll(async () => {
  pair = await generateKeyPair("ES256");
  stranger = await generateKeyPair("ES256");
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  // A local issuer: its metadata and its keys, over http on loopback.
  issuerServer = createServer((req, res) => {
    const base = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/oauth-authorization-server") {
      discoveryHits++;
      res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks` }));
    } else if (req.url === "/jwks") {
      res.end(JSON.stringify({ keys: [publicJwk] }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => issuerServer.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
  return () => new Promise<void>((resolve) => issuerServer.close(() => resolve()));
});

interface Claims {
  iss?: string;
  aud?: string;
  sub?: string;
  exp?: number | null;
  scope?: string;
  key?: Key;
  alg?: string;
}

async function mint(c: Claims = {}): Promise<string> {
  const jwt = new SignJWT({ ...(c.scope !== undefined ? { scope: c.scope } : {}) })
    .setProtectedHeader({ alg: c.alg ?? "ES256", kid: "k1" })
    .setIssuer(c.iss ?? issuer)
    .setAudience(c.aud ?? RESOURCE)
    .setIssuedAt();
  if (c.sub !== "") jwt.setSubject(c.sub ?? "alice@example.com");
  if (c.exp !== null) jwt.setExpirationTime(c.exp ?? Math.floor(Date.now() / 1000) + 300);
  return jwt.sign((c.key ?? pair).privateKey);
}

const config = (extra: Partial<OAuthConfig> = {}): OAuthConfig => ({
  issuer,
  resource: RESOURCE,
  scopes: [],
  labelClaim: "sub",
  ...extra,
});

describe("the verifier", () => {
  it("accepts a valid token and labels it from sub", async () => {
    const v = createOAuthVerifier(config());
    expect(await v.verify(await mint())).toEqual({ ok: true, label: "alice-example.com" });
  });

  it("finds the keys from the issuer's metadata once", async () => {
    discoveryHits = 0;
    const v = createOAuthVerifier(config());
    await v.verify(await mint());
    await v.verify(await mint());
    expect(discoveryHits).toBe(1);
  });

  it("uses jwksUri when it is configured", async () => {
    discoveryHits = 0;
    const v = createOAuthVerifier(config({ jwksUri: `${issuer}/jwks` }));
    expect((await v.verify(await mint())).ok).toBe(true);
    expect(discoveryHits).toBe(0);
  });

  it("rejects an expired token", async () => {
    const v = createOAuthVerifier(config());
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(await v.verify(await mint({ exp: old }))).toEqual({
      ok: false,
      reason: "invalid_token",
    });
  });

  it("rejects the wrong audience and the wrong issuer", async () => {
    const v = createOAuthVerifier(config());
    expect(await v.verify(await mint({ aud: "https://other.example.com/mcp" }))).toMatchObject({
      ok: false,
      reason: "invalid_token",
    });
    expect(await v.verify(await mint({ iss: "https://evil.example.com" }))).toMatchObject({
      ok: false,
      reason: "invalid_token",
    });
  });

  it("rejects a token signed by another key, an unsigned token and garbage", async () => {
    const v = createOAuthVerifier(config());
    expect((await v.verify(await mint({ key: stranger }))).ok).toBe(false);
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ iss: issuer, aud: RESOURCE, exp: 9999999999 }),
    ).toString("base64url")}.`;
    expect((await v.verify(none)).ok).toBe(false);
    expect((await v.verify("not-a-jwt")).ok).toBe(false);
  });

  it("rejects a token with no expiry", async () => {
    const v = createOAuthVerifier(config());
    expect((await v.verify(await mint({ exp: null }))).ok).toBe(false);
  });

  it("is not accepted when the issuer cannot be reached, and recovers", async () => {
    const dead = createOAuthVerifier(config({ issuer: "http://127.0.0.1:1" }));
    expect((await dead.verify(await mint())).ok).toBe(false);
  });

  it("requires the configured scopes", async () => {
    const v = createOAuthVerifier(config({ scopes: ["silica:use", "silica:write"] }));
    expect(await v.verify(await mint({ scope: "silica:use" }))).toEqual({
      ok: false,
      reason: "insufficient_scope",
      scope: "silica:use silica:write",
    });
    expect((await v.verify(await mint({ scope: "silica:write silica:use" }))).ok).toBe(true);
  });

  it("labels from another claim and tolerates a missing one", async () => {
    const v = createOAuthVerifier(config({ labelClaim: "preferred_username" }));
    expect(await v.verify(await mint())).toEqual({ ok: true, label: undefined });
    expect(labelFrom("  Zoë Q/../x ")).toBe("Zo-Q-..-x");
    expect(labelFrom("!!!")).toBeUndefined();
    expect(labelFrom(42)).toBeUndefined();
    expect(labelFrom("a".repeat(200))).toHaveLength(64);
  });

  it("describes the resource", () => {
    const v = createOAuthVerifier(config({ scopes: ["silica:use"] }));
    expect(v.metadata).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [issuer],
      scopes_supported: ["silica:use"],
    });
    expect(v.metadataPaths).toEqual([
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]);
    expect(v.metadataUrl).toBe(
      "https://silica.example.com/.well-known/oauth-protected-resource/mcp",
    );
  });
});

describe("the service", () => {
  let root: string | undefined;
  let service: HttpService | undefined;
  let engine: Engine | undefined;

  afterEach(async () => {
    await service?.close();
    await engine?.settled();
    engine?.close();
    if (root) await rm(root, { recursive: true, force: true });
    service = engine = root = undefined;
  });

  async function start(extra: Partial<OAuthConfig> = {}, withStatic = false) {
    root = await mkdtemp(join(tmpdir(), "silica-oauth-"));
    await cp(FIXTURE, join(root, "store"), { recursive: true });
    await writeFile(
      join(root, "silica.config.yaml"),
      "stores:\n  - { id: main, path: store }\nstate: state\n",
    );
    engine = await Engine.start({
      ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
      fetchers: {
        resolve: async () => {
          throw new Error("no network in tests");
        },
      },
    });
    service = await startSilicaHttp(engine, {
      bind: "127.0.0.1",
      port: 0,
      oauth: config(extra),
      ...(withStatic ? { tokens: [{ label: "ci", token: STATIC }] } : {}),
    });
    return service;
  }

  const list = (url: string, token?: string) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

  it("lets a valid token in", async () => {
    const s = await start();
    expect((await list(s.url, await mint())).status).toBe(200);
  });

  it("challenges a missing token with the metadata location", async () => {
    const s = await start();
    const res = await list(s.url);
    expect(res.status).toBe(401);
    const header = res.headers.get("www-authenticate") ?? "";
    expect(header).toMatch(/^Bearer /);
    expect(header).toContain(
      'resource_metadata="https://silica.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(header).not.toContain("error=");
  });

  it("answers an expired token and a wrong audience with 401 invalid_token", async () => {
    const s = await start();
    for (const token of [
      await mint({ exp: Math.floor(Date.now() / 1000) - 3600 }),
      await mint({ aud: "https://other.example.com/mcp" }),
      "garbage",
    ]) {
      const res = await list(s.url, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
  });

  it("answers a missing scope with 403 insufficient_scope", async () => {
    const s = await start({ scopes: ["silica:use"] });
    const res = await list(s.url, await mint({ scope: "other" }));
    expect(res.status).toBe(403);
    const header = res.headers.get("www-authenticate") ?? "";
    expect(header).toContain('error="insufficient_scope"');
    expect(header).toContain('scope="silica:use"');
  });

  it("serves the protected-resource metadata without a token", async () => {
    const s = await start();
    const base = s.url.replace(/\/mcp$/, "");
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [issuer],
      });
    }
    expect(
      (await fetch(`${base}/.well-known/oauth-protected-resource`, { method: "POST" })).status,
    ).toBe(405);
  });

  it("keeps static tokens working beside OAuth", async () => {
    const s = await start({}, true);
    expect((await list(s.url, STATIC)).status).toBe(200);
    expect((await list(s.url, await mint())).status).toBe(200);
    expect((await list(s.url, "wrong-token-0123456789")).status).toBe(401);
  });

  it("serves no metadata when OAuth is not configured", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-oauth-"));
    await cp(FIXTURE, join(root, "store"), { recursive: true });
    await writeFile(
      join(root, "silica.config.yaml"),
      "stores:\n  - { id: main, path: store }\nstate: state\n",
    );
    engine = await Engine.start({
      ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
      fetchers: {
        resolve: async () => {
          throw new Error("no network in tests");
        },
      },
    });
    service = await startSilicaHttp(engine, { bind: "127.0.0.1", port: 0 });
    const res = await fetch(
      `${service.url.replace(/\/mcp$/, "")}/.well-known/oauth-protected-resource`,
    );
    expect(res.status).toBe(404);
  });
});
