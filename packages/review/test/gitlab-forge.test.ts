import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitlabRestForge, glabForge, LABELS } from "../src/index.ts";

let server: Server;
let url = "";
const calls: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }> =
  [];
let notes: Array<{ id: number; body: string; system?: boolean }> = [];
let labels: string[] = [];
let mergeStatus = 200;
const tokens = new Set<string>();

const MR = {
  iid: 5,
  state: "opened",
  source_branch: "silica/x-1",
  target_branch: "main",
  sha: "h".repeat(40),
  source_project_id: 1,
  target_project_id: 1,
  diff_refs: { base_sha: "b".repeat(40), head_sha: "h".repeat(40), start_sha: "s".repeat(40) },
};

beforeEach(async () => {
  calls.length = 0;
  notes = [{ id: 1, body: "system note", system: true }];
  labels = ["silica:needs-human", "other"];
  mergeStatus = 200;
  tokens.clear();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    const u = new URL(req.url ?? "/", "http://x");
    calls.push({ method: req.method ?? "", path: u.pathname, body });
    tokens.add(String(req.headers["private-token"]));
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const p = u.pathname.replace("/api/v4/projects/g%2Fr", "");
    const m = () => ({ ...MR, labels });
    if (p === "/merge_requests/5" && req.method === "GET") return send(200, m());
    if (p === "/merge_requests/5" && req.method === "PUT") {
      const add = body?.add_labels ? [String(body.add_labels)] : [];
      const rm = String(body?.remove_labels ?? "").split(",");
      labels = [...labels.filter((l) => !rm.includes(l)), ...add];
      return send(200, m());
    }
    if (p === "/merge_requests") {
      return send(200, [m(), { ...MR, iid: 6, source_branch: "feature/y", labels: [] }]);
    }
    if (p === "/merge_requests/5/notes" && req.method === "GET") return send(200, notes);
    if (p === "/merge_requests/5/notes" && req.method === "POST") {
      notes.push({ id: notes.length + 1, body: String(body?.body) });
      return send(201, {});
    }
    if (p.startsWith("/merge_requests/5/notes/") && req.method === "PUT") {
      const n = notes.find((x) => x.id === Number(p.split("/").at(-1)));
      if (n) n.body = String(body?.body);
      return send(200, {});
    }
    if (p.startsWith("/statuses/")) return send(201, {});
    if (p === "/merge_requests/5/approve") return send(201, {});
    if (p === "/merge_requests/5/merge")
      return send(mergeStatus, mergeStatus === 200 ? {} : { message: "405 Method Not Allowed" });
    return send(404, { message: p });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v4`;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

const client = (token = "tok") =>
  gitlabRestForge({ host: "gitlab.com", path: "g/r", token, apiUrl: url });

describe("GitLab REST forge", () => {
  it("reads a merge request and lists only Silica's branches", async () => {
    expect(await client().getPr(5)).toMatchObject({
      number: 5,
      headRef: "silica/x-1",
      headSha: "h".repeat(40),
      baseRef: "main",
      baseSha: "b".repeat(40),
      state: "open",
      fromFork: false,
      labels: ["silica:needs-human", "other"],
    });
    expect((await client().listOpen("silica/")).map((p) => p.number)).toEqual([5]);
    expect(client().remote).toBe("https://gitlab.com/g/r.git");
    expect(tokens).toEqual(new Set(["tok"]));
  });

  it("marks a merge request from another project", async () => {
    const forge = gitlabRestForge({ host: "gitlab.com", path: "g/r", token: "t", apiUrl: url });
    MR.source_project_id = 2;
    try {
      expect((await forge.getPr(5)).fromFork).toBe(true);
    } finally {
      MR.source_project_id = 1;
    }
  });

  it("posts a comment once and updates it afterwards, ignoring system notes", async () => {
    const forge = client();
    await forge.comment(5, "<!-- m -->", "first");
    expect(await forge.hasComment(5, "<!-- m -->")).toBe(true);
    await forge.comment(5, "<!-- m -->", "second");
    expect(notes.filter((n) => n.system !== true)).toHaveLength(1);
    expect(notes[1]?.body).toBe("<!-- m -->\nsecond");
    expect(await forge.hasComment(5, "<!-- other -->")).toBe(false);
  });

  it("swaps the label within its family and leaves others alone", async () => {
    await client().setLabel(5, "silica:auto", LABELS);
    expect(labels.sort()).toEqual(["other", "silica:auto"]);
    const before = calls.length;
    await client().setLabel(5, "silica:auto", LABELS);
    expect(calls.slice(before).map((c) => c.method)).toEqual(["GET"]);
  });

  it("sets a status on the commit, approves, and merges with the head sha", async () => {
    const forge = client();
    await forge.status("abc", "failure", "x".repeat(300));
    await forge.approve(5, "ok");
    expect(await forge.merge(5, "h")).toEqual({ ok: true });
    const status = calls.find((c) => c.path.includes("/statuses/abc"));
    expect(status?.body).toMatchObject({ state: "failed", name: "silica/verify-pr" });
    expect(String(status?.body?.description)).toHaveLength(140);
    expect(calls.find((c) => c.path.endsWith("/merge"))?.body).toEqual({ sha: "h", squash: true });
  });

  it("reports a refused merge and hides the token in errors", async () => {
    mergeStatus = 405;
    expect(await client().merge(5, "h")).toEqual({ ok: false, reason: "405 Method Not Allowed" });
    const err = await client("secret-tok")
      .getPr(99)
      .catch((e: Error) => e.message);
    expect(err).toMatch(/HTTP 404/);
    expect(err).not.toContain("secret-tok");
  });
});

describe("glab forge", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "silica-glab-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("runs the matching glab api calls", async () => {
    const log = join(dir, "log");
    const script = join(dir, "glab");
    await writeFile(
      script,
      `#!/bin/sh
echo "$@" >> "${log}"
case "$2" in
  projects/g%2Fr/merge_requests/5) echo '${JSON.stringify({ ...MR, labels: ["silica:needs-human"] })}' ;;
esac
`,
    );
    await chmod(script, 0o755);
    const forge = glabForge({ host: "gitlab.com", path: "g/r", cwd: dir, command: script });
    expect(await forge.getPr(5)).toMatchObject({ headRef: "silica/x-1", baseSha: "b".repeat(40) });
    await forge.setLabel(5, "silica:auto", LABELS);
    expect(await forge.merge(5, "h")).toEqual({ ok: true });
    const text = await readFile(log, "utf8");
    expect(text).toContain("api projects/g%2Fr/merge_requests/5 --hostname gitlab.com -X GET");
    expect(text).toContain("-f add_labels=silica:auto -f remove_labels=silica:needs-human");
    expect(text).toContain("-X PUT -f sha=h -F squash=true");
  });

  it("reports a failing glab as a refused merge", async () => {
    const script = join(dir, "glab");
    await writeFile(script, "#!/bin/sh\necho 'merge blocked' >&2\nexit 1\n");
    await chmod(script, 0o755);
    const forge = glabForge({ host: "gitlab.com", path: "g/r", cwd: dir, command: script });
    expect((await forge.merge(5, "h")).ok).toBe(false);
  });
});
