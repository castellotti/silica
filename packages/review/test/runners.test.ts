import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ForgeClient, LABELS, type PullRequest, reviewPr, watch } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");

let root: string;
let work: string;
let remote: string;
let clone: string;

function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, env, encoding: "utf8" },
  ).trim();
}

async function edit(path: string, from: string, to: string): Promise<void> {
  const file = join(work, path);
  const text = await readFile(file, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(file, text.replace(from, to));
}

/** An in-memory forge over the local bare remote. */
class FakeForge implements ForgeClient {
  remote = "";
  prs = new Map<number, PullRequest>();
  comments = new Map<number, Map<string, string>>();
  statuses: Array<{ sha: string; state: string }> = [];
  labels = new Map<number, Set<string>>();
  approvals: number[] = [];
  merges: number[] = [];
  refuseMerge: string | undefined;

  add(number: number, headRef: string, over: Partial<PullRequest> = {}): void {
    this.prs.set(number, {
      number,
      headRef,
      headSha: over.headSha ?? git(work, "rev-parse", headRef),
      baseRef: "main",
      baseSha: git(work, "rev-parse", "main"),
      state: "open",
      labels: [],
      ...over,
    });
  }
  async getPr(n: number) {
    const pr = this.prs.get(n);
    if (!pr) throw new Error("no such pull request");
    return pr;
  }
  async listOpen(prefix: string) {
    return [...this.prs.values()].filter((p) => p.state === "open" && p.headRef.startsWith(prefix));
  }
  async comment(n: number, marker: string, body: string) {
    const all = this.comments.get(n) ?? new Map<string, string>();
    all.set(marker, `${marker}\n${body}`);
    this.comments.set(n, all);
  }
  async hasComment(n: number, marker: string) {
    return this.comments.get(n)?.has(marker) ?? false;
  }
  async status(sha: string, state: "success" | "failure" | "pending") {
    this.statuses.push({ sha, state });
  }
  async setLabel(n: number, label: string, family: readonly string[]) {
    const set = this.labels.get(n) ?? new Set<string>();
    for (const l of family) set.delete(l);
    set.add(label);
    this.labels.set(n, set);
  }
  async approve(n: number) {
    this.approvals.push(n);
  }
  async merge(n: number) {
    if (this.refuseMerge) return { ok: false as const, reason: this.refuseMerge };
    this.merges.push(n);
    const pr = this.prs.get(n);
    if (pr) pr.state = "merged";
    return { ok: true as const };
  }
}

let forge: FakeForge;

/** Moves the source on main, and opens a branch that repairs the fact derived from it. */
async function openRepair(branch: string, number: number, value = "9090") {
  git(work, "checkout", "-q", "main");
  await edit("snapshots/service-a/config.json", '"port": 8787', `"port": ${value}`);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "source moved");
  git(work, "checkout", "-q", "-b", branch);
  await edit("services/service-a.md", "port: 8787", `port: ${value}`);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "Update services/service-a#port from its source");
  git(work, "push", "-q", "origin", "main", branch);
  git(work, "checkout", "-q", "main");
  forge.add(number, branch);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-runners-"));
  work = join(root, "work");
  remote = join(root, "remote.git");
  clone = join(root, "clone");
  await cp(FIXTURE, work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(root, "clone", "-q", "--bare", work, remote);
  git(work, "remote", "add", "origin", remote);
  git(root, "clone", "-q", remote, clone);
  forge = new FakeForge();
  forge.remote = remote;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const options = () => ({
  repo: clone,
  forge,
  clock: { now: () => new Date("2026-11-12T12:00:00Z") },
});

describe("review (manual runner)", () => {
  it("prints the report and changes nothing without --post", async () => {
    await openRepair("silica/a-port-1", 1);
    const r = await reviewPr(options(), 1);
    expect(r.report.ok).toBe(true);
    expect(r.posted).toBe(false);
    expect(forge.comments.size).toBe(0);
    expect(forge.statuses).toEqual([]);
  });

  it("posts the report as a comment, a status and a label", async () => {
    await openRepair("silica/a-port-1", 1);
    const r = await reviewPr({ ...options(), post: true }, 1);
    expect(r.posted).toBe(true);
    expect([...(forge.comments.get(1)?.values() ?? [])][0]).toContain("## Silica check: passed");
    expect(forge.statuses).toEqual([{ sha: r.pr.headSha, state: "success" }]);
    expect(forge.labels.get(1)).toEqual(new Set(["silica:auto"]));
  });

  it("refuses to merge a failed change, and merges it over the check with a reason that is recorded", async () => {
    await openRepair("silica/a-port-1", 1, "1");
    // The source says 1 after the move; hand-edit the fact to something else.
    git(work, "checkout", "-q", "silica/a-port-1");
    await edit("services/service-a.md", "port: 1", "port: 2");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "hand edit");
    git(work, "push", "-q", "-f", "origin", "silica/a-port-1");
    git(work, "checkout", "-q", "main");
    forge.add(2, "silica/a-port-1");

    const refused = await reviewPr({ ...options(), merge: true }, 2);
    expect(refused.report.ok).toBe(false);
    expect(refused.merged).toBe(false);
    expect(refused.refused).toContain("check failed");
    expect(forge.merges).toEqual([]);

    const forced = await reviewPr({ ...options(), merge: true, override: "owner confirmed 2" }, 2);
    expect(forced.merged).toBe(true);
    const recorded = [...(forge.comments.get(2)?.values() ?? [])].join("\n");
    expect(recorded).toContain("Reason given: owner confirmed 2");
    expect(forge.merges).toEqual([2]);
  });

  it("refuses to merge a change that needs a person, and reports a forge refusal", async () => {
    await openRepair("silica/a-port-1", 1);
    git(work, "checkout", "-q", "silica/a-port-1");
    await writeFile(join(work, "NOTES.txt"), "x");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "notes");
    git(work, "push", "-q", "-f", "origin", "silica/a-port-1");
    git(work, "checkout", "-q", "main");
    forge.add(3, "silica/a-port-1");
    const r = await reviewPr({ ...options(), merge: true }, 3);
    expect(r.report.automergeEligible).toBe(false);
    expect(r.refused).toContain("needs a person");
    expect(forge.merges).toEqual([]);
  });

  it("merges a change fit to merge, and says when the forge refuses", async () => {
    await openRepair("silica/a-port-1", 1);
    forge.refuseMerge = "required check missing";
    const no = await reviewPr({ ...options(), merge: true }, 1);
    expect(no.merged).toBe(false);
    expect(no.refused).toContain("required check missing");
    forge.refuseMerge = undefined;
    const yes = await reviewPr({ ...options(), merge: true, approve: true }, 1);
    expect(yes.merged).toBe(true);
    expect(forge.approvals).toEqual([1]);
  });

  it("does not approve a failed change", async () => {
    await openRepair("silica/a-port-1", 1);
    git(work, "checkout", "-q", "silica/a-port-1");
    await edit("services/service-a.md", "port: 9090", "port: 5");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "hand edit");
    git(work, "push", "-q", "-f", "origin", "silica/a-port-1");
    git(work, "checkout", "-q", "main");
    forge.add(4, "silica/a-port-1");
    const r = await reviewPr({ ...options(), approve: true }, 4);
    expect(r.approved).toBe(false);
    expect(forge.approvals).toEqual([]);
  });
});

describe("review --watch (reviewer process)", () => {
  it("reports each head once, merges what is fit, and ignores other branches", async () => {
    await openRepair("silica/a-port-1", 1);
    forge.add(7, "feature/other", { headSha: "1".repeat(40) });
    const seen: number[] = [];
    await watch({ ...options(), once: true, merge: true, onResult: (r) => seen.push(r.pr.number) });
    expect(seen).toEqual([1]);
    expect(forge.merges).toEqual([1]);
    expect(forge.labels.get(1)).toEqual(new Set(["silica:auto"]));

    // A second pass finds nothing new on an open pull request it has already reported.
    forge.prs.set(5, { ...(forge.prs.get(1) as PullRequest), number: 5, state: "open" });
    forge.comments.set(
      5,
      new Map([[`<!-- silica:verify-pr head=${forge.prs.get(5)?.headSha} -->`, "x"]]),
    );
    const again: number[] = [];
    await watch({
      ...options(),
      once: true,
      merge: true,
      onResult: (r) => again.push(r.pr.number),
    });
    expect(again).toEqual([]);
  });

  it("ignores a branch from a fork", async () => {
    await openRepair("silica/a-port-1", 1);
    const pr = forge.prs.get(1);
    if (pr) pr.fromFork = true;
    await watch({ ...options(), once: true, merge: true });
    expect(forge.merges).toEqual([]);
    expect(forge.comments.get(1)).toBeUndefined();
    await expect(reviewPr({ ...options(), merge: true }, 1)).rejects.toThrow("fork");
  });

  it("does not merge when the store says never, and keeps going after an error", async () => {
    await openRepair("silica/a-port-1", 1);
    forge.add(9, "silica/missing", { headSha: "0".repeat(40) });
    const errors: number[] = [];
    await watch({
      ...options(),
      once: true,
      merge: true,
      automerge: "never",
      onError: (n) => errors.push(n),
    });
    expect(forge.merges).toEqual([]);
    expect(errors).toEqual([9]);
    expect(forge.labels.get(1)).toEqual(new Set(["silica:auto"]));
    expect(LABELS).toContain("silica:auto");
  });
});
