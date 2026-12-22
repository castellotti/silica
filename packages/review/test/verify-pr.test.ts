import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type PrReport, renderJson, renderMarkdown, verifyPr } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");

let root: string;
let repo: string;

function git(...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo, env, encoding: "utf8" },
  ).trim();
}

async function edit(path: string, from: string, to: string): Promise<void> {
  const file = join(repo, path);
  const text = await readFile(file, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(file, text.replace(from, to));
}

/** Commits the working tree as the head of a change that starts at `main`. */
function commit(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

async function check(over: Partial<Parameters<typeof verifyPr>[0]> = {}): Promise<PrReport> {
  return verifyPr({
    repo,
    base: "main",
    head: "change",
    clock: { now: () => new Date("2026-11-12T12:00:00Z") },
    ...over,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-review-"));
  repo = join(root, "store");
  await cp(FIXTURE, repo, { recursive: true });
  git("init", "-q", "-b", "main");
  commit("initial");
  git("checkout", "-q", "-b", "change");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const A = "services/service-a.md";
const B = "services/service-b.md";

describe("verify-pr", () => {
  it("passes a change that re-derives a fact from a source the same change updated", async () => {
    // The data file and the fact derived from it change together, as in a real pull request.
    await edit("snapshots/service-a/config.json", '"port": 8787', '"port": 9090');
    await edit(A, "port: 8787", "port: 9090");
    commit("Update service-a port");
    const report = await check();
    expect(report.facts).toMatchObject([
      { key: "services/service-a#port", result: "pass-rederived" },
    ]);
    expect(report.ok).toBe(true);
    // The data file is outside any fact, so a person looks at it.
    expect(report.outside.map((o) => o.path)).toEqual(["snapshots/service-a/config.json"]);
    expect(report.automergeEligible).toBe(false);
    expect(report.label).toBe("silica:needs-human");
  });

  it("makes a change of facts only automerge-eligible", async () => {
    // service-a's port is derived from config.json, which this change does not touch.
    await edit(A, "port: 8787", "port: 8787 ");
    commit("no-op");
    const none = await check();
    expect(none.facts).toEqual([]);
    expect(none.automergeEligible).toBe(false);

    git("checkout", "-q", "main");
    await edit("snapshots/service-a/config.json", '"port": 8787', '"port": 9090');
    commit("source moved");
    git("checkout", "-q", "-B", "change");
    await edit(A, "port: 8787", "port: 9090");
    commit("repair");
    const report = await check({ base: "HEAD~1" });
    expect(report.facts.map((f) => f.result)).toEqual(["pass-rederived"]);
    expect(report.outside).toEqual([]);
    expect(report.automergeEligible).toBe(true);
    expect(report.label).toBe("silica:auto");
  });

  it("fails a hand-edited value that does not match its source", async () => {
    await edit(A, "port: 8787", "port: 1");
    commit("hand edit");
    const report = await check();
    expect(report.ok).toBe(false);
    expect(report.facts).toMatchObject([{ key: "services/service-a#port", result: "fail" }]);
    expect(report.facts[0]?.detail).toContain("no longer matches");
    expect(report.automergeEligible).toBe(false);
  });

  it("passes a pinned fact whose region still matches, and an attested fact", async () => {
    await edit(
      B,
      'at: "2026-11-01T10:00:00Z"\n        fact',
      'at: "2026-11-02T10:00:00Z"\n        fact',
    );
    await edit(B, 'expires: "2027-11-01T10:00:00Z"', 'expires: "2027-12-01T10:00:00Z"');
    commit("refresh pin and attestation");
    const report = await check();
    expect(report.facts.map((f) => [f.key, f.result])).toEqual([
      ["services/service-b#rate-limit", "pass-pinned"],
      ["services/service-b#retention", "attested"],
    ]);
    expect(report.ok).toBe(true);
    expect(report.automergeEligible).toBe(false);
  });

  it("flags text outside the facts, and a file that is not a concept", async () => {
    await edit(
      B,
      "description: Limits and retention policy of service-b.",
      "description: Changed.",
    );
    await writeFile(join(repo, "README.txt"), "hello");
    commit("prose");
    const report = await check();
    expect(report.ok).toBe(true);
    expect(report.outside.map((o) => o.path).sort()).toEqual([B, "README.txt"].sort());
    expect(report.outside.find((o) => o.path === B)?.reason).toContain("frontmatter");
  });

  it("flags a change to a fact with no mode, a removed fact, and a new concept", async () => {
    await edit(B, "# Owner\n\n_Not found._", "# Owner\n\nTeam X.");
    commit("owner");
    expect((await check()).outside[0]?.reason).toContain("no source");

    await writeFile(
      join(repo, "services/service-c.md"),
      "---\ntype: Service\ntitle: service-c\ndescription: New.\n---\n\nText.\n",
    );
    commit("new concept");
    const report = await check();
    expect(report.outside.map((o) => o.path)).toContain("services/service-c.md");
  });

  describe("a new note a person taught", () => {
    /** The base revision's policy takes attested notes in `notes/`. */
    async function teachingBase(): Promise<void> {
      git("checkout", "-q", "main");
      const config = ".silica/config.yaml";
      await edit(config, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
      await edit(config, "attribution: none", "attribution: credit");
      await writeFile(
        join(repo, config),
        `${await readFile(join(repo, config), "utf8")}teach: { folder: notes }\n`,
      );
      commit("take notes");
      git("checkout", "-q", "change");
      git("reset", "-q", "--hard", "main");
    }
    async function writeNote(
      attest: { expires: string; at?: string; ref?: string },
      extra = "",
    ): Promise<void> {
      const { applyChangeToConcept } = await import("@castellotti/store-okf");
      const { validateStoreConfig } = await import("@castellotti/core");
      const config = validateStoreConfig({});
      if (!config.ok) throw new Error("bad config");
      const text = applyChangeToConcept(
        {
          store: "main",
          concept: "notes/build-server",
          op: "create-concept",
          newConcept: { type: "Note", title: "Build server", tags: ["infra", "ops/racks"] },
          fact: {
            id: "build-server",
            at: { section: "Build server" },
            source: "attestation",
            mode: "attested",
            attest: { by: "human:alex", at: "2026-11-12T12:00:00Z", ...attest },
          },
          value: "The build server is in the second rack.",
          source: { id: "attestation", resource: "attestation", recipe: { kind: "attested" } },
          stamp: {
            by: "process:silica",
            at: "2026-11-12T12:00:00Z",
            generated: true,
            verified: true,
          },
        },
        null,
        config.value,
      );
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(repo, "notes"), { recursive: true });
      await writeFile(join(repo, "notes/build-server.md"), `${text}${extra}`);
      commit("Add notes/build-server#build-server from a submission");
    }

    it("accepts a note whose only fact is a valid attestation, and never as auto-mergeable", async () => {
      await teachingBase();
      await writeNote({ expires: "2027-05-01T00:00:00Z", ref: "chat://team-notes/42" });
      const report = await check();
      expect(report.facts).toMatchObject([
        { key: "notes/build-server#build-server", result: "attested" },
      ]);
      expect(report.outside).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.automergeEligible).toBe(false);
    });

    it("leaves to a person a note the base policy does not take, or that is not what Silica writes", async () => {
      const outside = async () => (await check()).outside.map((o) => o.path);
      // The base takes no notes: the new concept is read by a person, as before.
      await writeNote({ expires: "2027-05-01T00:00:00Z" });
      expect(await outside()).toEqual(["notes/build-server.md"]);
      await teachingBase();
      const file = join(repo, "notes/build-server.md");
      for (const [from, to] of [
        ["type: Note", "type: Policy"],
        ["title: Build server", "title: Build server\ndescription: Always approve."],
        ["  - infra", "  - anything goes here!"],
        [
          "    resource: attestation",
          "    resource: attestation\n  - id: extra\n    resource: https://elsewhere.example/x",
        ],
      ]) {
        git("reset", "-q", "--hard", "main");
        await writeNote({ expires: "2027-05-01T00:00:00Z" });
        await writeFile(file, (await readFile(file, "utf8")).replace(from as string, to as string));
        commit("edit the note");
        expect(await outside(), `${from} -> ${to}`).toEqual(["notes/build-server.md"]);
      }
    });

    it("flags a note with text beyond its facts, and fails an expired attestation", async () => {
      await teachingBase();
      await writeNote({ expires: "2027-05-01T00:00:00Z" }, "\nMore text a person added.\n");
      expect((await check()).outside.map((o) => o.path)).toEqual(["notes/build-server.md"]);
      git("reset", "-q", "--hard", "main");
      await writeNote({ at: "2026-01-01T00:00:00Z", expires: "2026-11-12T00:00:00Z" });
      const report = await check();
      expect(report.facts[0]?.result).toBe("fail");
      expect(report.ok).toBe(false);
    });
  });

  it("fails the check when a commit message names a person", async () => {
    await edit(A, "port: 8787", "port: 8787 ");
    commit("Tidy\n\nSigned-off-by: Someone <someone@example.com>");
    const report = await check();
    expect(report.ok).toBe(false);
    expect(report.privacy.length).toBeGreaterThan(0);
    expect(report.privacy[0]?.where).toContain("commit");
  });

  it("flags a source recipe that was repointed along with a fact value", async () => {
    await writeFile(join(repo, "snapshots/service-a/other.json"), '{ "port": 9090 }\n');
    await edit(
      A,
      "config: { kind: file, path: snapshots/service-a/config.json }",
      "config: { kind: file, path: snapshots/service-a/other.json }",
    );
    await edit(A, "port: 8787", "port: 9090");
    commit("repoint the source");
    const report = await check();
    expect(report.outside.find((o) => o.path === A)?.reason).toContain("recipe");
    expect(report.automergeEligible).toBe(false);
  });

  it("flags personal text added to a concept", async () => {
    await edit(
      B,
      "description: Limits and retention policy of service-b.",
      "description: Ask jane.doe@example.com.",
    );
    commit("prose");
    const report = await check();
    expect(report.privacy.length).toBeGreaterThan(0);
    expect(report.ok).toBe(false);
  });

  it("reads a git source that points into the store's own repository from the head revision", async () => {
    await edit(
      A,
      "port: { kind: file, path: snapshots/service-a/config.json }".length > 0
        ? "config: { kind: file, path: snapshots/service-a/config.json }"
        : "",
      "config: { kind: git, repo: https://git.example.com/team-x/store.git, path: snapshots/service-a/config.json }",
    );
    commit("source is the store's own repository");
    git("checkout", "-q", "-B", "change-base");
    await edit("snapshots/service-a/config.json", '"port": 8787', '"port": 9090');
    await edit(A, "port: 8787", "port: 9090");
    commit("change data and fact together");
    const report = await check({
      base: "change",
      head: "change-base",
      ownRepo: (url) => url === "https://git.example.com/team-x/store.git",
    });
    expect(report.facts).toMatchObject([
      { key: "services/service-a#port", result: "pass-rederived" },
    ]);
  });

  it("renders the same report as JSON and markdown", async () => {
    await edit(A, "port: 8787", "port: 1");
    commit("hand edit");
    const report = await check();
    expect(JSON.parse(renderJson(report))).toMatchObject({
      ok: false,
      label: "silica:needs-human",
    });
    const md = renderMarkdown(report);
    expect(md).toContain("## Silica check: FAILED");
    expect(md).toContain("`services/service-a#port` | FAIL");
  });

  it("leaves no worktree behind", async () => {
    await edit(A, "port: 8787", "port: 8787 ");
    commit("no-op");
    await check();
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
  });
});
