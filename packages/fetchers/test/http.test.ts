import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { AllowRule, FetchCtx } from "@castellotti/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HttpFetcher, type HttpFetcherOptions, isTextType } from "../src/http.ts";
import {
  makeCert,
  removeDir,
  resolver,
  startServer,
  type TestCert,
  type TestServer,
} from "./servers.ts";

const ctx = (ms = 10_000): FetchCtx => ({ deadline: { expiresAt: Date.now() + ms } });
const sha = (bytes: string | Buffer) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const HTML =
  "<html><head><title>x</title></head><body><h2>Limits</h2><p>100 per minute</p></body></html>";
const README = "# Service A\n\nport 8080\n";

let cert: TestCert;
let server: TestServer;
let version = "v1";
let base: string;
let port: number;

function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer = "",
) {
  res.writeHead(status, headers);
  res.end(body);
}

beforeAll(async () => {
  cert = await makeCert();
  server = await startServer(cert, (req, res) => {
    const url = new URL(req.url ?? "/", "https://x");
    const here = `https://docs.example.com:${port}`;
    switch (url.pathname) {
      case "/page.html":
        return send(res, 200, { "content-type": "text/html; charset=utf-8" }, HTML);
      case "/readme.md":
        return send(res, 200, { "content-type": "text/markdown" }, README);
      case "/data.json":
        return send(res, 200, { "content-type": "application/json" }, '{"port":8080}');
      case "/etag": {
        const etag = `"${version}"`;
        if (req.headers["if-none-match"] === etag) return send(res, 304, { etag });
        return send(res, 200, { "content-type": "text/plain", etag }, `content ${version}`);
      }
      case "/last-modified": {
        const stamp = "Wed, 11 Nov 2026 10:00:00 GMT";
        if (req.headers["if-modified-since"] === stamp) return send(res, 304, {});
        return send(res, 200, { "content-type": "text/plain", "last-modified": stamp }, "dated");
      }
      case "/big":
        return send(res, 200, { "content-type": "text/plain" }, "x".repeat(200));
      case "/declared-huge":
        // Declares a body far over the limit, sends a little and stalls.
        res.writeHead(200, { "content-type": "text/plain", "content-length": "1000000000" });
        res.write("x");
        return;
      case "/big-chunked":
        res.writeHead(200, { "content-type": "text/plain" });
        for (let i = 0; i < 20; i++) res.write("x".repeat(20));
        return res.end();
      case "/gzip":
        return send(
          res,
          200,
          { "content-type": "text/plain", "content-encoding": "gzip" },
          gzipSync(README),
        );
      case "/gzip-bomb":
        return send(
          res,
          200,
          { "content-type": "text/plain", "content-encoding": "gzip" },
          gzipSync("y".repeat(100_000)),
        );
      case "/image.png":
        return send(
          res,
          200,
          { "content-type": "image/png" },
          Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        );
      case "/no-type":
        res.removeHeader("content-type");
        return send(res, 200, {}, "untyped");
      case "/latin1":
        return send(
          res,
          200,
          { "content-type": "text/plain; charset=ISO-8859-1" },
          Buffer.from([0x63, 0x61, 0x66, 0xe9]),
        );
      case "/utf16":
        return send(
          res,
          200,
          { "content-type": "text/plain; charset=utf-16le" },
          Buffer.from("port 8080", "utf16le"),
        );
      case "/bad-utf8":
        return send(res, 200, { "content-type": "text/plain" }, Buffer.from([0x63, 0xff, 0xfe]));
      case "/redirect-ok":
        return send(res, 302, { location: "/readme.md" });
      case "/redirect-private":
        return send(res, 302, { location: `https://private.example.com:${port}/readme.md` });
      case "/redirect-offlist":
        return send(res, 301, { location: `https://other.example.com:${port}/readme.md` });
      case "/redirect-http":
        return send(res, 307, { location: `http://docs.example.com:${port}/readme.md` });
      case "/loop":
        return send(res, 302, { location: `${here}/loop` });
      case "/missing":
        return send(res, 404, { "content-type": "text/plain" }, "no");
      case "/gone":
        return send(res, 410, {});
      case "/error":
        return send(res, 500, {});
      case "/slow":
        return; // never answers
      default:
        return send(res, 404, {});
    }
  });
  port = server.port;
  base = `https://docs.example.com:${port}`;
});

afterAll(async () => {
  await server.close();
  await removeDir(cert.dir);
});

beforeEach(() => {
  server.requests.length = 0;
  version = "v1";
});

const NAMES = {
  "docs.example.com": "127.0.0.1",
  "other.example.com": "127.0.0.1",
  "private.example.com": "10.0.0.1",
};
/** The test server is on loopback; tests other than the guard's own allow exactly that address. */
const loopbackOnly = (address: string) => address === "127.0.0.1";

function fetcher(options: Partial<HttpFetcherOptions> = {}) {
  const r = resolver(NAMES);
  const allow: AllowRule[] = [
    { kind: "http", host: `docs.example.com:${port}` },
    { kind: "http", host: `private.example.com:${port}` },
  ];
  const f = new HttpFetcher({
    allow,
    resolve: r.resolve,
    addressAllowed: loopbackOnly,
    ca: [cert.cert],
    ...options,
  });
  return { f, calls: r.calls };
}

const http = (path: string) => ({ kind: "http" as const, url: `${base}${path}` });

describe("HttpFetcher", () => {
  it("fetches markdown as is, with a hash of the body as its revision", async () => {
    const result = await fetcher().f.fetch(http("/readme.md"), ctx());
    expect(result).toEqual({
      ok: true,
      rev: sha(README),
      text: README,
      mediaType: "text/markdown",
    });
  });

  it("converts HTML to markdown-shaped text", async () => {
    const result = await fetcher().f.fetch(http("/page.html"), ctx());
    expect(result).toEqual({
      ok: true,
      rev: sha(HTML),
      text: "## Limits\n\n100 per minute\n",
      mediaType: "text/markdown",
    });
  });

  it("passes JSON through", async () => {
    const result = await fetcher().f.fetch(http("/data.json"), ctx());
    expect(result).toMatchObject({
      ok: true,
      text: '{"port":8080}',
      mediaType: "application/json",
    });
  });

  it("sends no credentials or cookies and names itself generically", async () => {
    await fetcher().f.fetch(http("/readme.md"), ctx());
    const headers = server.requests[0]?.headers ?? {};
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
    expect(headers["user-agent"]).toBe("silica-fetcher");
  });

  it("decompresses gzip, and refuses a body that decompresses past the limit", async () => {
    expect(await fetcher().f.fetch(http("/gzip"), ctx())).toMatchObject({ ok: true, text: README });
    expect(await fetcher({ maxBytes: 1000 }).f.fetch(http("/gzip-bomb"), ctx())).toMatchObject({
      ok: false,
      reason: "too-large",
    });
  });

  it("decodes a declared charset and refuses bytes that are not valid in it", async () => {
    expect(await fetcher().f.fetch(http("/utf16"), ctx())).toMatchObject({
      ok: true,
      text: "port 8080",
    });
    expect(await fetcher().f.fetch(http("/latin1"), ctx())).toMatchObject({
      ok: true,
      text: "café",
    });
    expect(await fetcher().f.fetch(http("/bad-utf8"), ctx())).toMatchObject({
      ok: false,
      reason: "unsupported-media-type",
    });
  });

  it("follows a redirect within the allowlist", async () => {
    const result = await fetcher().f.fetch(http("/redirect-ok"), ctx());
    expect(result).toMatchObject({ ok: true, text: README });
  });

  it("maps 404 and 410 to not-found and other statuses to unreachable", async () => {
    const { f } = fetcher();
    expect(await f.fetch(http("/missing"), ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await f.fetch(http("/gone"), ctx())).toMatchObject({ ok: false, reason: "not-found" });
    expect(await f.fetch(http("/error"), ctx())).toMatchObject({
      ok: false,
      reason: "unreachable",
    });
  });

  it("connects to the address it checked, without resolving the host again", async () => {
    // A resolver that answers with a public-looking but unusable address after the first lookup
    // (DNS rebinding) must not change where the request goes.
    let lookups = 0;
    const f = new HttpFetcher({
      allow: [{ kind: "http", host: `docs.example.com:${port}` }],
      resolve: async () => [{ address: lookups++ === 0 ? "127.0.0.1" : "192.0.2.1", family: 4 }],
      addressAllowed: () => true,
      ca: [cert.cert],
    });
    expect(await f.fetch(http("/readme.md"), ctx())).toMatchObject({ ok: true });
    expect(lookups).toBe(1);
  });

  it("verifies the server certificate against the host name", async () => {
    const f = new HttpFetcher({
      allow: [{ kind: "http", host: `docs.example.com:${port}` }],
      resolve: resolver(NAMES).resolve,
      addressAllowed: loopbackOnly,
    });
    expect(await f.fetch(http("/readme.md"), ctx())).toMatchObject({
      ok: false,
      reason: "unreachable",
    });
  });

  describe("probe", () => {
    it("fetches the first time, then asks with If-None-Match and keeps the revision on 304", async () => {
      const { f } = fetcher();
      const first = await f.probe(http("/etag"), ctx());
      expect(first).toEqual({ ok: true, rev: sha("content v1") });
      const second = await f.probe(http("/etag"), ctx());
      expect(second).toEqual(first);
      expect(server.requests.map((r) => r.headers["if-none-match"])).toEqual([undefined, '"v1"']);
      version = "v2";
      expect(await f.probe(http("/etag"), ctx())).toEqual({ ok: true, rev: sha("content v2") });
    });

    it("asks with If-Modified-Since when the server sent Last-Modified", async () => {
      const { f } = fetcher();
      const first = await f.probe(http("/last-modified"), ctx());
      expect(await f.probe(http("/last-modified"), ctx())).toEqual(first);
      expect(server.requests[1]?.headers["if-modified-since"]).toBe(
        "Wed, 11 Nov 2026 10:00:00 GMT",
      );
    });

    it("gives the same revision as fetch", async () => {
      const { f } = fetcher();
      const fetched = await f.fetch(http("/readme.md"), ctx());
      const probed = await f.probe(http("/readme.md"), ctx());
      expect(fetched.ok && probed.ok && fetched.rev === probed.rev).toBe(true);
    });

    it("never sends a conditional request from fetch", async () => {
      const { f } = fetcher();
      // The first fetch remembers the validators; the second must still ask for the whole body.
      await f.fetch(http("/etag"), ctx());
      expect(await f.fetch(http("/etag"), ctx())).toMatchObject({ ok: true, text: "content v1" });
      expect(server.requests.map((r) => r.headers["if-none-match"])).toEqual([
        undefined,
        undefined,
      ]);
    });
  });

  describe("shared requests", () => {
    it("gives concurrent fetches of one URL one request", async () => {
      const { f } = fetcher();
      const results = await Promise.all([1, 2, 3].map(() => f.fetch(http("/readme.md"), ctx())));
      expect(server.requests).toHaveLength(1);
      for (const r of results) expect(r).toMatchObject({ ok: true, text: README });
    });

    it("shares one request between a probe and a fetch, and does not mix URLs", async () => {
      const { f } = fetcher();
      const [probed, fetched, other] = await Promise.all([
        f.probe(http("/readme.md"), ctx()),
        f.fetch(http("/readme.md"), ctx()),
        f.fetch(http("/data.json"), ctx()),
      ]);
      expect(server.requests.map((r) => r.path).sort()).toEqual(["/data.json", "/readme.md"]);
      expect(probed).toEqual({ ok: true, rev: sha(README) });
      expect(fetched).toMatchObject({ ok: true, text: README });
      expect(other).toMatchObject({ ok: true, text: '{"port":8080}' });
    });

    it("does not remember a fetched body: the next fetch asks again", async () => {
      const { f } = fetcher();
      await f.fetch(http("/readme.md"), ctx());
      await f.fetch(http("/readme.md"), ctx());
      expect(server.requests).toHaveLength(2);
    });

    it("lets one caller give up while another keeps waiting on the same request", async () => {
      const { f } = fetcher();
      const [short, long] = await Promise.all([
        f.fetch(http("/slow"), ctx(200)),
        f.fetch(http("/slow"), ctx(700)),
      ]);
      expect(short).toMatchObject({ ok: false, reason: "deadline" });
      expect(long).toMatchObject({ ok: false, reason: "deadline" });
      expect(server.requests).toHaveLength(1);
    });

    it("starts a new request once every caller has given up on the last", async () => {
      const { f } = fetcher();
      await f.fetch(http("/slow"), ctx(150));
      await f.fetch(http("/slow"), ctx(150));
      expect(server.requests).toHaveLength(2);
    });
  });

  describe("reusing a probed body", () => {
    it("serves the fetch after a probe from the probe's download", async () => {
      const { f } = fetcher();
      const probed = await f.probe(http("/readme.md"), ctx());
      const fetched = await f.fetch(http("/readme.md"), ctx());
      expect(server.requests).toHaveLength(1);
      expect(fetched).toMatchObject({ ok: true, text: README, mediaType: "text/markdown" });
      expect(probed.ok && fetched.ok && probed.rev === fetched.rev).toBe(true);
    });

    it("converts a reused HTML body like a fresh one", async () => {
      const { f } = fetcher();
      await f.probe(http("/page.html"), ctx());
      const fresh = await fetcher().f.fetch(http("/page.html"), ctx());
      expect(server.requests).toHaveLength(2);
      expect(await f.fetch(http("/page.html"), ctx())).toEqual(fresh);
      expect(server.requests).toHaveLength(2);
    });

    it("keeps serving fetches for a minute, and asks again after", async () => {
      let offset = 0;
      const { f } = fetcher({ now: () => Date.now() + offset });
      await f.probe(http("/readme.md"), ctx(300_000));
      offset = 59_000;
      await f.fetch(http("/readme.md"), ctx(300_000));
      await f.fetch(http("/readme.md"), ctx(300_000));
      expect(server.requests).toHaveLength(1);
      offset = 60_001;
      await f.fetch(http("/readme.md"), ctx(300_000));
      expect(server.requests).toHaveLength(2);
    });

    it("keeps at most eight bodies, dropping the oldest", async () => {
      const { f } = fetcher();
      const url = (n: number) => http(`/readme.md?n=${n}`);
      for (let n = 1; n <= 9; n++) await f.probe(url(n), ctx());
      expect(server.requests).toHaveLength(9);
      await f.fetch(url(9), ctx());
      expect(server.requests).toHaveLength(9);
      await f.fetch(url(1), ctx());
      expect(server.requests).toHaveLength(10);
    });

    it("keeps a body from a probe whose validators had expired", async () => {
      const { f } = fetcher();
      await f.probe(http("/etag"), ctx());
      version = "v2";
      expect(await f.probe(http("/etag"), ctx())).toEqual({ ok: true, rev: sha("content v2") });
      expect(await f.fetch(http("/etag"), ctx())).toMatchObject({ ok: true, text: "content v2" });
      expect(server.requests).toHaveLength(2);
    });

    it("does not keep the body of a probe answered 304", async () => {
      const { f } = fetcher();
      await f.fetch(http("/etag"), ctx()); // remembers the validators
      await f.probe(http("/etag"), ctx()); // 304
      await f.fetch(http("/etag"), ctx());
      expect(server.requests).toHaveLength(3);
    });

    it("checks the address policy again before reusing a body", async () => {
      let open = true;
      const { f, calls } = fetcher({ addressAllowed: (a) => open && loopbackOnly(a) });
      await f.probe(http("/redirect-ok"), ctx());
      const before = calls.length;
      expect(await f.fetch(http("/redirect-ok"), ctx())).toMatchObject({ ok: true, text: README });
      // One lookup for each URL the body was read through.
      expect(calls.length - before).toBe(2);
      open = false;
      expect(await f.fetch(http("/redirect-ok"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(server.requests).toHaveLength(2);
    });

    it("refuses a reuse when the host no longer resolves to a public address", async () => {
      const names: Record<string, string> = { ...NAMES };
      const f = new HttpFetcher({
        allow: [{ kind: "http", host: `docs.example.com:${port}` }],
        resolve: resolver(names).resolve,
        addressAllowed: (a) => a === "127.0.0.1",
        ca: [cert.cert],
      });
      await f.probe(http("/readme.md"), ctx());
      names["docs.example.com"] = "10.0.0.1";
      expect(await f.fetch(http("/readme.md"), ctx())).toMatchObject({ ok: false });
      expect(server.requests).toHaveLength(1);
    });
  });

  describe("SSRF guard", () => {
    it("refuses a private IP literal without any network activity", async () => {
      const { f, calls } = fetcher({
        allow: [{ kind: "http", host: `docs.example.com:${port}` }],
        addressAllowed: () => true,
      });
      for (const url of [
        `https://127.0.0.1:${port}/readme.md`,
        `https://[::1]:${port}/readme.md`,
        `https://169.254.169.254/latest/meta-data/`,
        `https://2130706433:${port}/readme.md`,
      ]) {
        expect(await f.fetch({ kind: "http", url }, ctx())).toMatchObject({
          ok: false,
          reason: "not-allowed",
        });
      }
      expect(calls).toEqual([]);
      expect(server.requests).toEqual([]);
    });

    it("refuses a name that resolves to loopback under the default address policy", async () => {
      const r = resolver(NAMES);
      const f = new HttpFetcher({
        allow: [{ kind: "http", host: `docs.example.com:${port}` }],
        resolve: r.resolve,
        ca: [cert.cert],
      });
      expect(await f.fetch(http("/readme.md"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(await f.probe(http("/readme.md"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(r.calls).toEqual(["docs.example.com", "docs.example.com"]);
      expect(server.requests).toEqual([]);
    });

    it("refuses a redirect to a name that resolves to a private address", async () => {
      const { f, calls } = fetcher();
      const result = await f.fetch(http("/redirect-private"), ctx());
      expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
      expect(calls).toEqual(["docs.example.com", "private.example.com"]);
      expect(server.requests.map((r) => r.path)).toEqual(["/redirect-private"]);
    });

    it("refuses a redirect to a host that is not on the allowlist", async () => {
      const { f, calls } = fetcher();
      expect(await f.fetch(http("/redirect-offlist"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(calls).toEqual(["docs.example.com"]);
    });

    it("refuses a redirect to plain http", async () => {
      const { f } = fetcher();
      expect(await f.fetch(http("/redirect-http"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(server.requests).toHaveLength(1);
    });

    it("stops after five redirects", async () => {
      const { f } = fetcher();
      expect(await f.fetch(http("/loop"), ctx())).toMatchObject({
        ok: false,
        reason: "unreachable",
      });
      expect(server.requests).toHaveLength(6);
      const fewer = await fetcher({ maxRedirects: 2 }).f.fetch(http("/loop"), ctx());
      expect(fewer).toMatchObject({ ok: false, reason: "unreachable" });
    });

    it("refuses an oversized body, declared or streamed", async () => {
      const { f } = fetcher({ maxBytes: 100 });
      expect(await f.fetch(http("/big"), ctx())).toMatchObject({ ok: false, reason: "too-large" });
      expect(await f.fetch(http("/big-chunked"), ctx())).toMatchObject({
        ok: false,
        reason: "too-large",
      });
      expect(await fetcher({ maxBytes: 200 }).f.fetch(http("/big"), ctx())).toMatchObject({
        ok: true,
      });
      // A declared length over the limit is refused at once, without waiting for the body.
      const started = Date.now();
      expect(
        await fetcher({ timeoutMs: 5000 }).f.fetch(http("/declared-huge"), ctx()),
      ).toMatchObject({ ok: false, reason: "too-large" });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("refuses a non-text media type and a missing one", async () => {
      const { f } = fetcher();
      expect(await f.fetch(http("/image.png"), ctx())).toMatchObject({
        ok: false,
        reason: "unsupported-media-type",
      });
      expect(await f.probe(http("/image.png"), ctx())).toMatchObject({
        ok: false,
        reason: "unsupported-media-type",
      });
      expect(await f.fetch(http("/no-type"), ctx())).toMatchObject({
        ok: false,
        reason: "unsupported-media-type",
      });
    });

    it("returns not-allowed for a disallowed source without any network activity", async () => {
      const { f, calls } = fetcher({
        allow: [{ kind: "http", host: "docs.example.com", path: "/public" }],
      });
      for (const src of [
        { kind: "http" as const, url: `https://docs.example.com/private/x` },
        { kind: "http" as const, url: `${base}/readme.md` },
        { kind: "http" as const, url: `http://docs.example.com/public/x` },
      ]) {
        expect(await f.fetch(src, ctx())).toMatchObject({ ok: false, reason: "not-allowed" });
        expect(await f.probe(src, ctx())).toMatchObject({ ok: false, reason: "not-allowed" });
      }
      expect(calls).toEqual([]);
      expect(server.requests).toEqual([]);
    });

    it("applies the deployment egress list as well as the store list", async () => {
      const { f, calls } = fetcher({ egress: [{ kind: "http", host: "other.example.com" }] });
      expect(await f.fetch(http("/readme.md"), ctx())).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      expect(calls).toEqual([]);
    });
  });

  describe("time limits", () => {
    it("reports the caller's deadline as deadline", async () => {
      const { f } = fetcher();
      expect(await f.fetch(http("/slow"), ctx(300))).toMatchObject({
        ok: false,
        reason: "deadline",
      });
      expect(await f.fetch(http("/readme.md"), ctx(-1))).toMatchObject({
        ok: false,
        reason: "deadline",
      });
    });

    it("reports its own time limit as unreachable", async () => {
      const { f } = fetcher({ timeoutMs: 300 });
      expect(await f.fetch(http("/slow"), ctx())).toMatchObject({
        ok: false,
        reason: "unreachable",
      });
    });
  });
});

describe("isTextType", () => {
  it.each([
    "text/plain",
    "text/html",
    "text/markdown",
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/atom+xml",
    "application/yaml",
    "application/xhtml+xml",
  ])("accepts %s", (type) => expect(isTextType(type)).toBe(true));

  it.each([
    "image/png",
    "application/octet-stream",
    "application/pdf",
    "application/zip",
    "video/mp4",
  ])("refuses %s", (type) => expect(isTextType(type)).toBe(false));
});
