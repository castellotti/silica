import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LookupResult } from "@castellotti/core";
import { afterEach, describe, expect, it } from "vitest";
import { detectFormat, Engine, loadDeploymentConfig } from "../src/index.ts";
import { git } from "./repos.ts";

const VAULT = join(import.meta.dirname, "..", "..", "..", "fixtures", "vault-obsidian");
const NOW = Date.parse("2026-11-17T12:00:00Z");
const A = "Notes/Service A";

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function replace(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(path, text.replace(from, to));
}

/** A copy of the fixture vault, an engine over it, and the vault's path. */
async function deploy(
  edit: (vault: string) => Promise<void> = async () => undefined,
): Promise<{ engine: Engine; vault: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-vault-engine-"));
  const vault = join(root, "vault");
  await cp(VAULT, vault, { recursive: true });
  await edit(vault);
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: notes, path: vault }\nstate: state\n",
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  engines.push(engine);
  return { engine, vault };
}

function fact(result: LookupResult, key: string) {
  const found = result.facts.find((f) => f.key === key);
  if (!found) throw new Error(`no ${key} in ${result.facts.map((f) => f.key).join(", ")}`);
  return found;
}

const drift = (vault: string) =>
  replace(join(vault, "snapshots/service-a/config.json"), '"port": 8787', '"port": 9090');

describe("an Obsidian vault served by the engine", () => {
  it("verifies the facts of the vault against their sources", async () => {
    const { engine } = await deploy();
    const result = await engine.lookup({ query: "service a port", limit: 3 });
    expect(result.coverage).toBe("covered");
    expect(fact(result, `${A}#port`)).toMatchObject({
      value: "8787",
      verdict: { level: "re-derived", verified: true },
    });
    expect(result.summary).toContain(`[VERIFIED: re-derived] Service A (${A}#port)`);
  });

  it("verifies every declared fact, and checks the vault clean", async () => {
    const { engine } = await deploy();
    const report = await engine.verify({ facts: "all" });
    expect(report.facts.map((f) => [f.key, f.verdict.level])).toEqual([
      [`${A}#build-command`, "re-derived"],
      [`${A}#port`, "re-derived"],
      [`${A}#run-locally`, "re-derived"],
    ]);
    expect(await engine.check("notes")).toMatchObject({ errors: [], warnings: [] });
  });

  it("answers from the live source when it moved, and writes nothing while writes are disabled", async () => {
    const { engine, vault } = await deploy(drift);
    const before = await readFile(join(vault, `${A}.md`), "utf8");
    const result = await engine.lookup({ query: "service a port", limit: 1 });
    expect(fact(result, `${A}#port`)).toMatchObject({
      value: "9090",
      storeUpdate: { status: "disabled" },
    });
    expect(await readFile(join(vault, `${A}.md`), "utf8")).toBe(before);
  });

  it("hands the repair over as a recipe: one line of the note, and the stamp in the sidecar", async () => {
    const { engine, vault } = await deploy(async (v) => {
      await drift(v);
      await replace(join(v, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
    });
    const result = await engine.lookup({ query: "service a port", limit: 1 });
    const update = fact(result, `${A}#port`).storeUpdate;
    expect(update?.status).toBe("recipe");
    const files = new Map(
      (update?.recipe ?? [])
        .filter((o) => o.op === "create_or_update_file")
        .map((o) => [(o as { path: string }).path, (o as unknown as { content: string }).content]),
    );
    expect([...files.keys()].sort()).toEqual([".silica/facts.json", `${A}.md`]);
    const note = await readFile(join(vault, `${A}.md`), "utf8");
    expect(files.get(`${A}.md`)).toBe(note.replace("port: 8787", "port: 9090"));
    const sidecar = JSON.parse(await readFile(join(vault, ".silica/facts.json"), "utf8"));
    const written = JSON.parse(files.get(".silica/facts.json") as string);
    expect(written.notes[A].verified.at).not.toBe(sidecar.notes[A].verified.at);
    written.notes[A].verified = sidecar.notes[A].verified;
    expect(written).toEqual(sidecar);
  });

  it("pushes the repair to a branch in local mode, changing one line of one note", async () => {
    const { engine, vault } = await deploy(async (v) => {
      await drift(v);
      await replace(join(v, ".silica/config.yaml"), "mode: disabled", "mode: local");
      git(v, "init", "-q", "-b", "main");
      git(v, "add", "-A");
      git(v, "commit", "-q", "-m", "initial");
      git(v, "clone", "-q", "--bare", v, join(v, "..", "remote.git"));
      git(v, "remote", "add", "origin", join(v, "..", "remote.git"));
      git(v, "fetch", "-q", "origin");
    });
    const result = await engine.lookup({ query: "service a port", limit: 1 });
    const update = fact(result, `${A}#port`).storeUpdate;
    expect(update?.status).toBe("queued");
    expect(git(vault, "status", "--porcelain")).toBe("");
    const remote = join(vault, "..", "remote.git");
    const branch = git(remote, "branch", "--list", "silica/*").trim();
    expect(branch).toContain("silica/");
    expect(git(remote, "diff", "--name-only", "main", branch).split("\n").sort()).toEqual([
      ".silica/facts.json",
      `${A}.md`,
    ]);
    expect(git(remote, "diff", "--numstat", "main", branch)).toContain(`1\t1\t${A}.md`);
  });
});

describe("which adapter a store directory gets", () => {
  async function dir(files: Record<string, string>): Promise<string> {
    root = await mkdtemp(join(tmpdir(), "silica-format-"));
    for (const [path, text] of Object.entries(files)) {
      const full = join(root, path);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, text);
    }
    return root;
  }

  it("follows the store config when it names a format", async () => {
    expect(await detectFormat(await dir({ ".silica/config.yaml": "format: obsidian\n" }))).toBe(
      "obsidian",
    );
    expect(
      await detectFormat(
        await dir({ ".silica/config.yaml": "format: okf\n", ".obsidian/app.json": "{}" }),
      ),
    ).toBe("okf");
  });

  it("recognises a vault by Obsidian's folder or claude-obsidian's marker", async () => {
    expect(await detectFormat(await dir({ ".obsidian/app.json": "{}" }))).toBe("obsidian");
    expect(await detectFormat(await dir({ ".claude-obsidian.json": "{}" }))).toBe("obsidian");
  });

  it("is OKF when nothing says otherwise, also with a config that cannot be read", async () => {
    expect(await detectFormat(await dir({ "a.md": "x" }))).toBe("okf");
    expect(await detectFormat(await dir({ ".silica/config.yaml": "format: [" }))).toBe("okf");
    expect(await detectFormat(join(tmpdir(), "silica-no-such-directory"))).toBe("okf");
  });
});

describe("a submission into a vault", () => {
  it("adds a section to a note and declares the fact in the sidecar", async () => {
    const { engine, vault } = await deploy(async (v) => {
      await replace(join(v, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
    });
    const r = await engine.submit({
      target: "Notes/Runbook",
      title: "Build notes",
      value: "```bash\nnpm run build\n```\n\nThe build writes to `dist/`.",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
      extract: { kind: "md-section", heading: "Building" },
    });
    expect(r).toMatchObject({ outcome: "accepted", mode: "derived" });
    expect(r.storeUpdate?.status).toBe("recipe");
    const files = new Map(
      (r.storeUpdate?.recipe ?? [])
        .filter((o) => o.op === "create_or_update_file")
        .map((o) => [(o as { path: string }).path, (o as unknown as { content: string }).content]),
    );
    const note = await readFile(join(vault, "Notes/Runbook.md"), "utf8");
    expect(files.get("Notes/Runbook.md")?.startsWith(note)).toBe(true);
    expect(files.get("Notes/Runbook.md")).toContain("## Build notes");
    expect(files.get("Notes/Runbook.md")).not.toContain("[^");
    const sidecar = JSON.parse(files.get(".silica/facts.json") as string);
    expect(sidecar.notes["Notes/Runbook"].facts.map((f: { id: string }) => f.id)).toEqual([
      "build-notes",
    ]);
    expect(sidecar.notes[A].facts).toHaveLength(3);
  });
});

describe("a note a person teaches an Obsidian vault", () => {
  it("is made with its sidecar entry and then served as attested", async () => {
    const { engine, vault } = await deploy(async (v) => {
      const file = join(v, ".silica/config.yaml");
      await replace(
        file,
        "allowRegexExtractor: false",
        "allowRegexExtractor: false\n  allowAttestedSubmissions: true",
      );
      await replace(file, "mode: disabled, attribution: none", "mode: recipe, attribution: credit");
      await writeFile(
        file,
        `${await readFile(file, "utf8")}teach: { folder: Notes/Taught, expiresDays: 90 }\n`,
      );
    });
    const r = await engine.submit({
      title: "Build server",
      value: "The build server is in the second rack.",
      source: { kind: "attested" },
      contributor: "alex",
      ref: "chat://team-notes/42",
      tags: ["infra"],
    });
    expect(r).toMatchObject({ outcome: "accepted", key: "Notes/Taught/build-server#build-server" });
    const files = (r.storeUpdate?.recipe ?? []).flatMap((op) =>
      op.op === "create_or_update_file" ? [op] : [],
    );
    expect(files.map((f) => f.path).sort()).toEqual([
      ".silica/facts.json",
      "Notes/Taught/build-server.md",
    ]);
    for (const f of files) {
      await mkdir(join(vault, f.path, ".."), { recursive: true });
      await writeFile(join(vault, f.path), f.content);
    }
    const { engine: after } = await deployOver(vault);
    const found = await after.lookup({ query: "build server rack" });
    expect(fact(found, "Notes/Taught/build-server#build-server")).toMatchObject({
      verdict: { level: "attested" },
      attestRef: "chat://team-notes/42",
    });
  });
});

/** Another engine over a vault that already exists (with what a recipe wrote into it). */
async function deployOver(vault: string): Promise<{ engine: Engine }> {
  // Under the test's root, so it is removed with it.
  const dir = join(root, "again");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "silica.config.yaml"),
    `stores:\n  - { id: notes, path: ${JSON.stringify(vault)} }\nstate: state\n`,
  );
  const loaded = await loadDeploymentConfig(join(dir, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  engines.push(engine);
  return { engine };
}
