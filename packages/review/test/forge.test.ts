import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ghForge, LABELS, restForge } from "../src/index.ts";

let server: Server;
let url = "";
const calls: Array<{ method: string; path: string; body: unknown }> = [];
let comments: Array<{ id: number; body: string }> = [];
let labels: string[] = [];
let mergeStatus = 200;

beforeEach(async () => {
  calls.length = 0;
  comments = [];
  labels = ["silica:needs-human", "other"];
  mergeStatus = 200;
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : undefined;
    const u = new URL(req.url ?? "/", "http://x");
    calls.push({ method: req.method ?? "", path: u.pathname, body });
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const p = u.pathname.replace("/repos/o/r", "");
    if (p === "/pulls/5") {
      return send(200, {
        number: 5,
        state: "open",
        merged_at: null,
        head: { ref: "silica/x-1", sha: "h".repeat(40) },
        base: { ref: "main", sha: "b".repeat(40) },
        labels: [{ name: "other" }],
      });
    }
    if (p === "/pulls") {
      return send(200, [
        {
          number: 5,
          state: "open",
          head: { ref: "silica/x-1", sha: "h1" },
          base: { ref: "main", sha: "b" },
          labels: [],
        },
        {
          number: 6,
          state: "open",
          head: { ref: "feature/y", sha: "h2" },
          base: { ref: "main", sha: "b" },
          labels: [],
        },
      ]);
    }
    if (p === "/issues/5/comments" && req.method === "GET") return send(200, comments);
    if (p === "/issues/5/comments" && req.method === "POST") {
      comments.push({ id: comments.length + 1, body: String(body.body) });
      return send(201, {});
    }
    if (p.startsWith("/issues/comments/")) {
      const c = comments.find((x) => x.id === Number(p.split("/").at(-1)));
      if (c) c.body = String(body.body);
      return send(200, {});
    }
    if (p === "/issues/5/labels" && req.method === "GET")
      return send(
        200,
        labels.map((name) => ({ name })),
      );
    if (p === "/issues/5/labels" && req.method === "POST") {
      labels.push(...body.labels);
      return send(200, {});
    }
    if (p.startsWith("/issues/5/labels/")) {
      labels = labels.filter((l) => l !== decodeURIComponent(p.split("/").at(-1) as string));
      return send(200, {});
    }
    if (p.startsWith("/statuses/")) return send(201, {});
    if (p === "/pulls/5/reviews") return send(200, {});
    if (p === "/pulls/5/merge")
      return send(
        mergeStatus,
        mergeStatus === 200 ? {} : { message: "Required status check is expected" },
      );
    return send(404, { message: p });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

const client = () => restForge({ owner: "o", name: "r", token: "tok", apiUrl: url });

describe("REST forge", () => {
  it("reads a pull request and lists only Silica's branches", async () => {
    expect(await client().getPr(5)).toMatchObject({
      number: 5,
      headRef: "silica/x-1",
      baseRef: "main",
      state: "open",
      labels: ["other"],
    });
    expect((await client().listOpen("silica/")).map((p) => p.number)).toEqual([5]);
  });

  it("posts a comment once and updates it afterwards", async () => {
    const forge = client();
    await forge.comment(5, "<!-- m -->", "first");
    expect(await forge.hasComment(5, "<!-- m -->")).toBe(true);
    await forge.comment(5, "<!-- m -->", "second");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe("<!-- m -->\nsecond");
    expect(await forge.hasComment(5, "<!-- other -->")).toBe(false);
  });

  it("swaps the label within its family and leaves others alone", async () => {
    await client().setLabel(5, "silica:auto", LABELS);
    expect(labels.sort()).toEqual(["other", "silica:auto"]);
  });

  it("sets a status on the commit, approves, and merges with the head sha", async () => {
    const forge = client();
    await forge.status("abc", "success", "ok");
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/statuses/abc",
      body: { state: "success", context: "silica/verify-pr" },
    });
    await forge.approve(5, "fine");
    expect(await forge.merge(5, "h".repeat(40))).toEqual({ ok: true });
    expect(calls.at(-1)?.body).toMatchObject({ sha: "h".repeat(40), merge_method: "squash" });
  });

  it("reports a refused merge with the forge's reason and never leaks the token", async () => {
    mergeStatus = 405;
    expect(await client().merge(5, "h")).toEqual({
      ok: false,
      reason: "Required status check is expected",
    });
    await expect(
      restForge({ owner: "o", name: "r", token: "secret-tok", apiUrl: url }).getPr(99),
    ).rejects.toThrow(/HTTP 404/);
    await expect(
      restForge({ owner: "o", name: "r", token: "secret-tok", apiUrl: url }).getPr(99),
    ).rejects.not.toThrow(/secret-tok/);
  });
});

describe("gh forge", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "silica-gh-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("runs the matching gh commands", async () => {
    const log = join(dir, "log");
    const script = join(dir, "gh");
    await writeFile(
      script,
      `#!/bin/sh
echo "$@" >> "${log}"
case "$1 $2" in
  "pr view") echo '{"number":5,"headRefName":"silica/x-1","headRefOid":"h","baseRefName":"main","state":"OPEN","labels":[{"name":"a"}]}' ;;
  "api repos/{owner}/{repo}/commits/main") echo base123 ;;
esac
`,
    );
    await chmod(script, 0o755);
    const forge = ghForge({ cwd: dir, remote: "r", path: script });
    expect(await forge.getPr(5)).toMatchObject({
      headRef: "silica/x-1",
      headSha: "h",
      baseSha: "base123",
      labels: ["a"],
    });
    await forge.setLabel(5, "silica:auto", LABELS);
    expect(await forge.merge(5, "h")).toEqual({ ok: true });
    const text = await readFile(log, "utf8");
    expect(text).toContain("pr edit 5 --remove-label silica:needs-human");
    expect(text).toContain("pr edit 5 --add-label silica:auto");
    expect(text).toContain("pr merge 5 --squash --match-head-commit h");
  });

  it("reports a failing gh as a refused merge", async () => {
    const script = join(dir, "gh");
    await writeFile(script, "#!/bin/sh\necho 'merge blocked' >&2\nexit 1\n");
    await chmod(script, 0o755);
    const forge = ghForge({ cwd: dir, remote: "r", path: script });
    const out = await forge.merge(5, "h");
    expect(out.ok).toBe(false);
  });
});
