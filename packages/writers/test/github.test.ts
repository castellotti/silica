import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChangeSet, WriteRequest } from "@castellotti/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appJwt, githubWriter, parseGithubRemote, tokenSource } from "../src/index.ts";

/** A small in-memory GitHub: one repository with a main branch and one file. */
class MockGithub {
  server!: Server;
  url = "";
  refs = new Map<string, string>([["main", "base0"]]);
  files = new Map<string, { sha: string; text: string }>([
    ["bundle/a.md", { sha: "blob1", text: "port: 8080\n" }],
  ]);
  pulls: Array<{ head: string; html_url: string; node_id: string; title: string; body: string }> =
    [];
  calls: string[] = [];
  tokens: string[] = [];
  autoMerge: "ok" | "refused" | "error" = "ok";
  deny: string | undefined; // a "METHOD path-fragment" that answers 403
  commits: Array<{ path: string; branch: string; message: string }> = [];

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw === "" ? undefined : (JSON.parse(raw) as Record<string, unknown>);
      const url = new URL(req.url ?? "/", "http://x");
      const key = `${req.method} ${url.pathname}`;
      this.calls.push(key);
      this.tokens.push(String(req.headers.authorization));
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (this.deny && key.includes(this.deny)) return send(403, { message: "denied" });
      const p = url.pathname.replace("/repos/o/r", "");
      if (key === "GET /repos/o/r") return send(200, { default_branch: "main" });
      let m = /^\/git\/ref\/heads\/(.+)$/.exec(p);
      if (req.method === "GET" && m) {
        const sha = this.refs.get(m[1] as string);
        return sha ? send(200, { object: { sha } }) : send(404, {});
      }
      if (req.method === "POST" && p === "/git/refs") {
        this.refs.set(String(body?.ref).replace("refs/heads/", ""), String(body?.sha));
        return send(201, {});
      }
      m = /^\/git\/refs\/heads\/(.+)$/.exec(p);
      if (req.method === "PATCH" && m) {
        this.refs.set(m[1] as string, String(body?.sha));
        return send(200, {});
      }
      m = /^\/contents\/(.+)$/.exec(p);
      if (m && req.method === "GET") {
        const f = this.files.get(decodeURIComponent(m[1] as string));
        return f
          ? send(200, {
              sha: f.sha,
              encoding: "base64",
              content: Buffer.from(f.text).toString("base64"),
            })
          : send(404, {});
      }
      if (m && req.method === "PUT") {
        const path = decodeURIComponent(m[1] as string);
        const old = this.files.get(path);
        if (old && body?.sha !== old.sha) return send(409, {});
        const text = Buffer.from(String(body?.content), "base64").toString("utf8");
        this.files.set(path, { sha: `blob${this.files.size}${text.length}`, text });
        this.commits.push({ path, branch: String(body?.branch), message: String(body?.message) });
        return send(old ? 200 : 201, {});
      }
      if (req.method === "GET" && p === "/pulls") {
        const head = url.searchParams.get("head")?.split(":")[1];
        return send(
          200,
          this.pulls.filter((x) => x.head === head),
        );
      }
      if (req.method === "POST" && p === "/pulls") {
        const pr = {
          head: String(body?.head),
          html_url: `https://github.com/o/r/pull/${this.pulls.length + 1}`,
          node_id: `PR_${this.pulls.length + 1}`,
          title: String(body?.title),
          body: String(body?.body),
        };
        this.pulls.push(pr);
        return send(201, pr);
      }
      if (key === "POST /graphql") {
        if (this.autoMerge === "error") return send(500, {});
        return send(
          200,
          this.autoMerge === "refused" ? { errors: [{ message: "no" }] } : { data: {} },
        );
      }
      return send(404, { message: key });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }
}

function request(over: Partial<WriteRequest> = {}): WriteRequest {
  const change = { store: "s", concept: "a", op: "update-fact", value: "9090" } as ChangeSet;
  return {
    store: "s",
    changes: [change],
    edits: [{ path: "a.md", previous: "port: 8080\n", next: "port: 9090\n" }],
    branch: "silica/a-port-1234abcd",
    automerge: false,
    commitMessage: "Update a#port from its source\n",
    title: "Update a#port from its source",
    body: "Body.\n",
    ...over,
  };
}

let gh: MockGithub;
const deadline = () => ({ expiresAt: Date.now() + 30_000 });
const writer = (extra: Partial<Parameters<typeof githubWriter>[0]> = {}) =>
  githubWriter({
    repo: { owner: "o", name: "r" },
    token: async () => "tok",
    pathPrefix: "bundle/",
    apiUrl: gh.url,
    ...extra,
  });

beforeEach(async () => {
  gh = new MockGithub();
  await gh.start();
});
afterEach(() => gh.stop());

describe("github writer", () => {
  it("creates the branch, commits the file and opens the pull request", async () => {
    const out = await writer().propose(request(), deadline());
    expect(out).toMatchObject({ status: "pr-opened", url: "https://github.com/o/r/pull/1" });
    expect(gh.refs.get("silica/a-port-1234abcd")).toBe("base0");
    expect(gh.files.get("bundle/a.md")?.text).toBe("port: 9090\n");
    expect(gh.commits).toEqual([
      {
        path: "bundle/a.md",
        branch: "silica/a-port-1234abcd",
        message: "Update a#port from its source\n",
      },
    ]);
    expect(gh.pulls[0]).toMatchObject({ title: "Update a#port from its source", body: "Body.\n" });
    expect(new Set(gh.tokens)).toEqual(new Set(["Bearer tok"]));
    expect(gh.calls).not.toContain("POST /graphql");
  });

  it("returns an existing pull request and writes nothing", async () => {
    gh.pulls.push({
      head: "silica/a-port-1234abcd",
      html_url: "https://github.com/o/r/pull/9",
      node_id: "x",
      title: "t",
      body: "b",
    });
    const out = await writer().propose(request(), deadline());
    expect(out).toMatchObject({ status: "pr-opened", url: "https://github.com/o/r/pull/9" });
    expect(gh.commits).toEqual([]);
  });

  it("moves a stale branch of the same name to the base", async () => {
    gh.refs.set("silica/a-port-1234abcd", "stale");
    const out = await writer().propose(request(), deadline());
    expect(out.status).toBe("pr-opened");
    expect(gh.refs.get("silica/a-port-1234abcd")).toBe("base0");
    expect(gh.calls).toContain("PATCH /repos/o/r/git/refs/heads/silica/a-port-1234abcd");
  });

  it("creates a file that does not exist yet", async () => {
    const out = await writer().propose(
      request({ edits: [{ path: "log.md", previous: null, next: "# Log\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("pr-opened");
    expect(gh.files.get("bundle/log.md")?.text).toBe("# Log\n");
  });

  it("reports a refused credential or missing permission as failed, without the token", async () => {
    gh.deny = "POST /repos/o/r/git/refs";
    const out = await writer({ token: async () => "secret-token" }).propose(request(), deadline());
    expect(out.status).toBe("failed");
    expect(out.detail).toContain("permission denied (HTTP 403)");
    expect(out.detail).not.toContain("secret-token");
    expect(gh.pulls).toEqual([]);
  });

  it("fails when the file on the base is not the one the change was made on", async () => {
    const out = await writer().propose(
      request({ edits: [{ path: "a.md", previous: "other\n", next: "x\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("failed");
    expect(gh.pulls).toEqual([]);
  });

  it("requests auto-merge only when the request allows it", async () => {
    const out = await writer().propose(request({ automerge: true }), deadline());
    expect(out.detail).toContain("auto-merge requested");
    expect(gh.calls).toContain("POST /graphql");
  });

  it("leaves the pull request for review when auto-merge is refused or fails", async () => {
    gh.autoMerge = "refused";
    const refused = await writer().propose(request({ automerge: true }), deadline());
    expect(refused).toMatchObject({ status: "pr-opened" });
    expect(refused.detail).toContain("waits for review");
    gh.pulls = [];
    gh.files.set("bundle/a.md", { sha: "blob1", text: "port: 8080\n" });
    gh.autoMerge = "error";
    const failed = await writer().propose(request({ automerge: true }), deadline());
    expect(failed).toMatchObject({ status: "pr-opened" });
    expect(failed.detail).toContain("waits for review");
  });

  it("never repeats an unexpected error's text, which could carry a secret", async () => {
    const out = await writer({
      token: async () => {
        throw new Error("bad header Bearer s3cret-token");
      },
    }).propose(request(), deadline());
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).not.toContain("s3cret");
  });

  it("refuses a branch that is not Silica's and a spent deadline", async () => {
    expect((await writer().propose(request({ branch: "main" }), deadline())).status).toBe("failed");
    const late = await writer().propose(request(), { expiresAt: Date.now() - 1 });
    expect(late.status).toBe("failed");
  });
});

describe("github credentials", () => {
  it("reads owner and name from https and ssh remotes of github.com only", () => {
    expect(parseGithubRemote("https://github.com/o/r.git")).toEqual({ owner: "o", name: "r" });
    expect(parseGithubRemote("https://github.com/o/r")).toEqual({ owner: "o", name: "r" });
    expect(parseGithubRemote("git@github.com:o/r.git")).toEqual({ owner: "o", name: "r" });
    expect(parseGithubRemote("https://gitlab.com/o/r.git")).toBeUndefined();
    expect(parseGithubRemote("https://github.com.evil.example/o/r.git")).toBeUndefined();
  });

  it("signs an App's JWT with RS256 and a short lifetime", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const now = Date.parse("2026-11-15T12:00:00Z");
    const jwt = appJwt({ id: "123", privateKey: pem.replaceAll("\n", "\\n") }, now);
    const [head, claims, sig] = jwt.split(".") as [string, string, string];
    const verify = createVerify("RSA-SHA256");
    verify.update(`${head}.${claims}`);
    expect(verify.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<
      string,
      number | string
    >;
    expect(c.iss).toBe("123");
    expect(Number(c.exp) - Number(c.iat)).toBeLessThanOrEqual(10 * 60);
    expect(Number(c.iat)).toBeLessThan(now / 1000);
  });

  it("exchanges the JWT for an installation token once, and reuses it", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    let calls = 0;
    const source = tokenSource(
      { app: { id: "1", privateKey: pem, installation: "42" } },
      {
        apiUrl: "https://api.example.test",
        now: () => Date.parse("2026-11-15T12:00:00Z"),
        fetch: async (url) => {
          calls++;
          expect(url).toBe("https://api.example.test/app/installations/42/access_tokens");
          return new Response(
            JSON.stringify({ token: "inst-token", expires_at: "2026-11-15T13:00:00Z" }),
            { status: 201 },
          );
        },
      },
    );
    expect(await source()).toBe("inst-token");
    expect(await source()).toBe("inst-token");
    expect(calls).toBe(1);
  });

  it("fails clearly when GitHub refuses the App", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const source = tokenSource(
      { app: { id: "1", privateKey: pem, installation: "42" } },
      { fetch: async () => new Response("{}", { status: 401 }) },
    );
    await expect(source()).rejects.toThrow("HTTP 401");
  });
});
