import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChangeSet, WriteRequest } from "@castellotti/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitlabWriter, parseGitlabRemote } from "../src/index.ts";

interface Mr {
  source_branch: string;
  target_branch?: string;
  web_url: string;
  iid: number;
  title: string;
  description: string;
}

/** A small in-memory GitLab: project `g/s/r` with a main branch and one file. */
class MockGitlab {
  server!: Server;
  url = "";
  branches = new Map<string, string>([["main", "base0"]]);
  files = new Map<string, string>([
    ["bundle/a.md", "port: 8080\n"],
    [".gitlab-ci.yml", "verify:\n  script: [true]\n"],
  ]);
  mrs: Mr[] = [];
  calls: string[] = [];
  tokens: string[] = [];
  merge: "ok" | "refused" = "ok";
  deny: string | undefined; // a "METHOD path-fragment" that answers 403
  commits: Array<{
    branch: string;
    startSha: string;
    force: unknown;
    message: string;
    actions: Array<{ action: string; path: string; text: string }>;
  }> = [];
  merged: unknown[] = [];
  pipeline = true;

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw === "" ? undefined : (JSON.parse(raw) as Record<string, unknown>);
      const url = new URL(req.url ?? "/", "http://x");
      const key = `${req.method} ${url.pathname}`;
      this.calls.push(key);
      this.tokens.push(String(req.headers["private-token"]));
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (this.deny && key.includes(this.deny)) return send(403, { message: "denied" });
      const prefix = "/api/v4/projects/g%2Fs%2Fr";
      if (!url.pathname.startsWith(prefix)) return send(404, { message: key });
      const p = url.pathname.slice(prefix.length);
      if (req.method === "GET" && p === "") return send(200, { default_branch: "main" });
      let m = /^\/repository\/branches\/(.+)$/.exec(p);
      if (req.method === "GET" && m) {
        const sha = this.branches.get(decodeURIComponent(m[1] as string));
        return sha ? send(200, { commit: { id: sha } }) : send(404, {});
      }
      m = /^\/repository\/files\/(.+)$/.exec(p);
      if (req.method === "GET" && m) {
        const text = this.files.get(decodeURIComponent(m[1] as string));
        return text !== undefined
          ? send(200, { encoding: "base64", content: Buffer.from(text).toString("base64") })
          : send(404, {});
      }
      if (req.method === "POST" && p === "/repository/commits") {
        const actions = ((body?.actions ?? []) as Array<Record<string, string>>).map((a) => ({
          action: String(a.action),
          path: String(a.file_path),
          text: Buffer.from(String(a.content), "base64").toString("utf8"),
        }));
        for (const a of actions) {
          const exists = this.files.has(a.path);
          if ((a.action === "create") === exists) return send(400, { message: "bad action" });
          this.files.set(a.path, a.text);
        }
        const branch = String(body?.branch);
        if (this.branches.has(branch) && body?.force !== true) return send(400, {});
        this.branches.set(branch, `commit-${this.commits.length + 1}`);
        this.commits.push({
          branch,
          startSha: String(body?.start_sha),
          force: body?.force,
          message: String(body?.commit_message),
          actions,
        });
        return send(201, { id: "c" });
      }
      if (req.method === "GET" && p === "/merge_requests") {
        const source = url.searchParams.get("source_branch");
        return send(
          200,
          this.mrs.filter(
            (x) =>
              x.source_branch === source &&
              (x.target_branch ?? "main") === url.searchParams.get("target_branch"),
          ),
        );
      }
      if (req.method === "POST" && p === "/merge_requests") {
        const mr: Mr = {
          source_branch: String(body?.source_branch),
          iid: this.mrs.length + 1,
          web_url: `https://gitlab.com/g/s/r/-/merge_requests/${this.mrs.length + 1}`,
          target_branch: String(body?.target_branch),
          title: String(body?.title),
          description: String(body?.description),
        };
        this.mrs.push(mr);
        return send(201, mr);
      }
      m = /^\/merge_requests\/(\d+)$/.exec(p);
      if (req.method === "GET" && m)
        return send(200, { head_pipeline: this.pipeline ? { id: 1 } : null });
      m = /^\/merge_requests\/(\d+)\/merge$/.exec(p);
      if (req.method === "PUT" && m) {
        if (this.merge === "refused") return send(405, { message: "Method Not Allowed" });
        this.merged.push(body);
        return send(200, {});
      }
      return send(404, { message: key });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v4`;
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

let gl: MockGitlab;
const deadline = () => ({ expiresAt: Date.now() + 30_000 });
const writer = (extra: Partial<Parameters<typeof gitlabWriter>[0]> = {}) =>
  gitlabWriter({
    project: { host: "gitlab.com", path: "g/s/r" },
    token: async () => "tok",
    pathPrefix: "bundle/",
    apiUrl: gl.url,
    sleep: async () => undefined,
    ...extra,
  });

beforeEach(async () => {
  gl = new MockGitlab();
  await gl.start();
});
afterEach(() => gl.stop());

describe("gitlab writer", () => {
  it("commits the file on a branch from the base and opens the merge request", async () => {
    const out = await writer().propose(request(), deadline());
    expect(out).toMatchObject({
      status: "pr-opened",
      url: "https://gitlab.com/g/s/r/-/merge_requests/1",
    });
    expect(gl.files.get("bundle/a.md")).toBe("port: 9090\n");
    expect(gl.commits).toEqual([
      {
        branch: "silica/a-port-1234abcd",
        startSha: "base0",
        force: true,
        message: "Update a#port from its source\n",
        actions: [{ action: "update", path: "bundle/a.md", text: "port: 9090\n" }],
      },
    ]);
    expect(gl.mrs[0]).toMatchObject({
      title: "Update a#port from its source",
      description: "Body.\n",
    });
    expect(new Set(gl.tokens)).toEqual(new Set(["tok"]));
    expect(gl.merged).toEqual([]);
  });

  it("ignores a merge request for the same branch into another target", async () => {
    gl.mrs.push({
      source_branch: "silica/a-port-1234abcd",
      target_branch: "other",
      web_url: "https://gitlab.com/g/s/r/-/merge_requests/9",
      iid: 9,
      title: "t",
      description: "b",
    });
    const out = await writer().propose(request(), deadline());
    expect(out.url).toBe("https://gitlab.com/g/s/r/-/merge_requests/2");
  });

  it("returns an existing merge request and writes nothing", async () => {
    gl.mrs.push({
      source_branch: "silica/a-port-1234abcd",
      web_url: "https://gitlab.com/g/s/r/-/merge_requests/9",
      iid: 9,
      title: "t",
      description: "b",
    });
    const out = await writer().propose(request(), deadline());
    expect(out).toMatchObject({
      status: "pr-opened",
      url: "https://gitlab.com/g/s/r/-/merge_requests/9",
    });
    expect(gl.commits).toEqual([]);
  });

  it("moves a stale branch of the same name to the base", async () => {
    gl.branches.set("silica/a-port-1234abcd", "stale");
    const out = await writer().propose(request(), deadline());
    expect(out.status).toBe("pr-opened");
    expect(gl.commits[0]).toMatchObject({ startSha: "base0", force: true });
    expect(gl.branches.get("silica/a-port-1234abcd")).toBe("commit-1");
  });

  it("creates a file that does not exist yet", async () => {
    const out = await writer().propose(
      request({ edits: [{ path: "log.md", previous: null, next: "# Log\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("pr-opened");
    expect(gl.files.get("bundle/log.md")).toBe("# Log\n");
    expect(gl.commits[0]?.actions).toEqual([
      { action: "create", path: "bundle/log.md", text: "# Log\n" },
    ]);
  });

  it("reports a refused credential or missing permission as failed, without the token", async () => {
    gl.deny = "POST /api/v4/projects/g%2Fs%2Fr/repository/commits";
    const out = await writer({ token: async () => "secret-token" }).propose(request(), deadline());
    expect(out.status).toBe("failed");
    expect(out.detail).toContain("permission denied (HTTP 403)");
    expect(out.detail).not.toContain("secret-token");
    expect(gl.mrs).toEqual([]);
  });

  it("fails when the file on the base is not the one the change was made on", async () => {
    const out = await writer().propose(
      request({ edits: [{ path: "a.md", previous: "other\n", next: "x\n" }] }),
      deadline(),
    );
    expect(out.status).toBe("failed");
    expect(gl.commits).toEqual([]);
    expect(gl.mrs).toEqual([]);
  });

  it("requests merge-when-pipeline-succeeds only when the request allows it", async () => {
    const out = await writer().propose(request({ automerge: true }), deadline());
    expect(out.detail).toContain("merge-when-pipeline-succeeds requested");
    expect(gl.merged).toEqual([
      { auto_merge: true, merge_when_pipeline_succeeds: true, squash: true },
    ]);
  });

  it("leaves the merge request for review when GitLab refuses auto-merge", async () => {
    gl.merge = "refused";
    const out = await writer().propose(request({ automerge: true }), deadline());
    expect(out).toMatchObject({ status: "pr-opened" });
    expect(out.detail).toContain("waits for review");
  });

  it("does not ask to merge where there is no pipeline to merge on", async () => {
    gl.pipeline = false;
    const out = await writer().propose(request({ automerge: true }), deadline());
    expect(out).toMatchObject({ status: "pr-opened" });
    expect(out.detail).toContain("no pipeline");
    expect(gl.merged).toEqual([]);
  });

  it("never repeats an unexpected error's text, which could carry a secret", async () => {
    const out = await writer({
      token: async () => {
        throw new Error("bad header s3cret-token");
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

describe("gitlab remotes", () => {
  it("reads host and project path from https and ssh remotes of known hosts only", () => {
    const project = { host: "gitlab.com", path: "g/s/r" };
    expect(parseGitlabRemote("https://gitlab.com/g/s/r.git")).toEqual(project);
    expect(parseGitlabRemote("https://oauth2:x@gitlab.com/g/s/r")).toEqual(project);
    expect(parseGitlabRemote("git@gitlab.com:g/s/r.git")).toEqual(project);
    expect(parseGitlabRemote("ssh://git@gitlab.com/g/s/r.git")).toEqual(project);
    expect(parseGitlabRemote("https://gitlab.com/solo")).toBeUndefined();
    expect(parseGitlabRemote("https://github.com/o/r.git")).toBeUndefined();
    expect(parseGitlabRemote("https://git.example.com/g/r.git")).toBeUndefined();
    expect(parseGitlabRemote("https://git.example.com/g/r.git", ["git.example.com"])).toEqual({
      host: "git.example.com",
      path: "g/r",
    });
    expect(parseGitlabRemote("git@Git.Example.com:g/r.git", ["git.example.com"])).toEqual({
      host: "git.example.com",
      path: "g/r",
    });
  });
});
