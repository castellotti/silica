import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GenerateConfig, validateGenerateConfig } from "@silica/core";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, type GenerateReport, loadDeploymentConfig } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-15T10:00:00Z");

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

/** A store that holds the fixture's source documents and no concept: nothing is generated yet. */
async function deploy(withConcepts = false): Promise<{ engine: Engine; store: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-generate-"));
  const store = join(root, "store");
  await mkdir(join(store, ".silica"), { recursive: true });
  await cp(join(FIXTURE, "snapshots"), join(store, "snapshots"), { recursive: true });
  await cp(join(FIXTURE, ".silica", "config.yaml"), join(store, ".silica", "config.yaml"));
  if (withConcepts)
    await cp(join(FIXTURE, "services"), join(store, "services"), { recursive: true });
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const engine = await Engine.start({
    ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  engines.push(engine);
  return { engine, store };
}

function configOf(raw: unknown): GenerateConfig {
  const checked = validateGenerateConfig(raw);
  if (!checked.ok) throw new Error(checked.errors.map((e) => `${e.path}: ${e.message}`).join("; "));
  return checked.value;
}

const FROM_FIXTURE = {
  v: 1,
  sources: [
    {
      from: { kind: "file", path: "snapshots/service-a/README.markdown" },
      concept: "services/{stem}",
      type: "Service",
      sourceId: "readme",
    },
    {
      from: { kind: "file", path: "snapshots/service-a/config.json" },
      concept: "services/service-a-config",
      type: "Service",
      sourceId: "config",
      facts: [
        {
          id: "port",
          at: { field: "port" },
          extract: { kind: "json-pointer", pointer: "/server/port" },
        },
        {
          id: "log-level",
          at: { section: "Log level" },
          extract: { kind: "json-pointer", pointer: "/log/level" },
        },
      ],
    },
  ],
};

const read = (path: string) => readFile(path, "utf8");
const key = (report: GenerateReport, k: string) =>
  report.concepts.flatMap((c) => c.facts).find((f) => f.key === k);

describe("generate", () => {
  it("reports what it would write and changes nothing without write", async () => {
    const { engine, store } = await deploy();
    const report = await engine.generate({ config: configOf(FROM_FIXTURE) });
    expect(report.ok).toBe(true);
    expect(report.write).toBe(false);
    expect(report.files.sort()).toEqual(
      ["services/README.md", "services/service-a-config.md"].sort(),
    );
    expect(report.concepts.flatMap((c) => c.facts.map((f) => f.action))).not.toContain("refused");
    expect(report.concepts.every((c) => c.facts.every((f) => !f.written))).toBe(true);
    await expect(read(join(store, "services/README.md"))).rejects.toThrow();
  });

  it("writes concepts that pass the store check, and verify finds every fact derived", async () => {
    const { engine, store } = await deploy();
    const report = await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    expect(report.ok).toBe(true);
    expect(report.concepts.map((c) => c.concept)).toEqual([
      "services/README",
      "services/service-a-config",
    ]);
    const readme = await read(join(store, "services/README.md"));
    expect(readme).toContain("title: service-a");
    expect(readme).toContain("# Running locally");
    expect(readme).toContain("[^readme]: README.markdown");
    expect(readme).toContain("mode: derived");

    const check = await engine.check();
    expect(check.errors).toEqual([]);

    const verified = await engine.verify({ facts: "all" });
    expect(verified.ok).toBe(true);
    expect(verified.facts.length).toBeGreaterThanOrEqual(5);
    for (const f of verified.facts) {
      expect(["re-derived", "unchanged"]).toContain(f.verdict.level);
    }
  });

  it("writes the same bytes a second time: no diff, nothing refused", async () => {
    const { engine, store } = await deploy();
    await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    const files = ["services/README.md", "services/service-a-config.md"];
    const before = await Promise.all(files.map((f) => read(join(store, f))));
    const again = await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    expect(again.files).toEqual([]);
    expect(again.ok).toBe(true);
    expect(again.concepts.flatMap((c) => c.facts).every((f) => f.action === "unchanged")).toBe(
      true,
    );
    expect(await Promise.all(files.map((f) => read(join(store, f))))).toEqual(before);
  });

  it("writes a pin for each fact, and none when pin is off", async () => {
    const { engine, store } = await deploy();
    await engine.generate({ config: configOf({ ...FROM_FIXTURE, pin: false }), write: true });
    expect(await read(join(store, "services/service-a-config.md"))).not.toContain("pin:");
    // Turning pins on adds them to the facts that exist, and verification then answers `unchanged`.
    const pinned = await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    expect(pinned.concepts.flatMap((c) => c.facts).every((f) => f.action === "updated")).toBe(true);
    expect(await read(join(store, "services/service-a-config.md"))).toContain("pin:");
    const verified = await engine.verify({ facts: "all" });
    expect(verified.facts.every((f) => f.verdict.level === "unchanged")).toBe(true);
  });

  it("makes a concept of each file a glob matches", async () => {
    const { engine } = await deploy();
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          {
            from: { kind: "file", dir: "snapshots", glob: "**/*.markdown" },
            concept: "docs/{path}",
            sourceId: "doc",
          },
        ],
      }),
      write: true,
    });
    expect(report.concepts.map((c) => c.concept)).toEqual([
      "docs/service-a/README",
      "docs/service-b/limits",
    ]);
    expect((await engine.check()).errors).toEqual([]);
  });

  it("adds facts to a concept that exists, and leaves its hand-written facts and pins alone", async () => {
    const { engine, store } = await deploy(true);
    const before = await read(join(store, "services/service-b.md"));
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          {
            from: { kind: "file", path: "snapshots/service-b/limits.markdown" },
            concept: "services/service-b",
            sourceId: "limits",
          },
        ],
      }),
      write: true,
    });
    expect(report.ok).toBe(true);
    expect(key(report, "services/service-b#rate-limiting")).toMatchObject({
      action: "created",
      written: true,
    });
    const after = await read(join(store, "services/service-b.md"));
    // The hand-written pinned fact, its pin and the other sections are as they were.
    for (const line of before.split("\n").slice(0, 28)) expect(after).toContain(line);
    expect(after).toContain("      mode: pinned");
    expect(after).toContain("# Owner\n\n_Not found._");
    expect((await engine.check()).errors).toEqual([]);
    const verified = await engine.verify({ facts: "all" });
    expect(verified.ok).toBe(true);
  });

  it("leaves alone a fact of the store that has the id but says something else", async () => {
    const { engine, store } = await deploy(true);
    const before = await read(join(store, "services/service-b.md"));
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          {
            from: { kind: "file", path: "snapshots/service-b/limits.markdown" },
            concept: "services/service-b",
            sourceId: "limits",
            facts: [
              {
                id: "rate-limit",
                at: { section: "Rate limiting" },
                extract: { kind: "md-section", heading: "Rate limiting" },
              },
            ],
            scanners: [],
          },
        ],
      }),
      write: true,
    });
    expect(key(report, "services/service-b#rate-limit")).toMatchObject({ action: "kept" });
    expect(report.files).toEqual([]);
    expect(await read(join(store, "services/service-b.md"))).toBe(before);
  });

  it("reports a source that cannot be read and goes on with the others", async () => {
    const { engine } = await deploy();
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          { from: { kind: "file", path: "snapshots/missing.md" }, concept: "x/missing" },
          { from: { kind: "file", path: "other/outside.md" }, concept: "x/outside" },
          {
            from: { kind: "file", path: "snapshots/service-b/limits.markdown" },
            concept: "x/limits",
          },
        ],
      }),
    });
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.source)).toEqual([
      "snapshots/missing.md",
      "other/outside.md",
    ]);
    expect(report.concepts.map((c) => c.concept)).toEqual(["x/limits"]);
  });

  it("does not make two concepts of one id", async () => {
    const { engine } = await deploy();
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          {
            from: { kind: "file", dir: "snapshots", glob: "**/*.markdown" },
            concept: "docs/{stem}x",
          },
          {
            from: { kind: "file", path: "snapshots/service-b/limits.markdown" },
            concept: "docs/limitsx",
          },
        ],
      }),
    });
    expect(report.problems).toEqual([
      expect.objectContaining({ detail: expect.stringContaining("already made from") }),
    ]);
  });

  it("reports a section it left out, and why", async () => {
    const { engine, store } = await deploy();
    await writeFile(
      join(store, "snapshots", "dups.markdown"),
      "# T\n\n## Usage\n\na\n\n## Usage\n\nb\n\n## Notes\n\ntext[^1]\n\n[^1]: n\n",
    );
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [{ from: { kind: "file", path: "snapshots/dups.markdown" }, concept: "x/dups" }],
      }),
      write: true,
    });
    expect(report.concepts[0]?.facts.map((f) => f.key)).toEqual(["x/dups#usage"]);
    expect(report.concepts[0]?.skipped.map((s) => s.what)).toEqual(["## Usage", "## Notes"]);
    expect((await engine.check()).errors).toEqual([]);
  });

  it("keeps sections with sub-sections apart, so every fact still reads back", async () => {
    const { engine, store } = await deploy();
    await writeFile(
      join(store, "snapshots", "nested.markdown"),
      [
        "# Tool",
        "",
        "## Configuration",
        "",
        "Set the port.",
        "",
        "### Ports",
        "",
        "The port is 8080.",
        "",
        "## Build",
        "",
        "```bash",
        "make",
        "```",
        "",
        "## Notes",
        "",
        "Last.",
        "",
      ].join("\n"),
    );
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          { from: { kind: "file", path: "snapshots/nested.markdown" }, concept: "x/nested" },
        ],
      }),
      write: true,
    });
    expect(report.ok).toBe(true);
    expect(report.concepts[0]?.facts.map((f) => f.key)).toEqual([
      "x/nested#configuration",
      "x/nested#build",
      "x/nested#build-code-0",
      "x/nested#notes",
    ]);
    const text = await read(join(store, "x/nested.md"));
    expect(text).toMatch(
      /\n## Configuration\n[\s\S]*\n### Ports\n[\s\S]*\n## Build\n[\s\S]*\n## Notes\n/,
    );
    expect((await engine.check()).errors).toEqual([]);
    const verified = await engine.verify({ facts: "all" });
    expect(verified.ok).toBe(true);
  });

  it("follows the source: a change is noticed by verify and taken up by the next run", async () => {
    const { engine, store } = await deploy();
    await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    const path = join(store, "snapshots/service-a/config.json");
    await writeFile(path, (await read(path)).replace("8787", "9090"));
    const drifted = await engine.verify({ facts: "all" });
    expect(drifted.ok).toBe(false);
    const report = await engine.generate({ config: configOf(FROM_FIXTURE), write: true });
    expect(key(report, "services/service-a-config#port")).toMatchObject({
      action: "updated",
      written: true,
    });
    expect((await engine.verify({ facts: "all" })).ok).toBe(true);
    expect(await read(join(store, "services/service-a-config.md"))).toContain("port: 9090");
  });

  it("reports a concept id it cannot write, and still makes the others", async () => {
    const { engine, store } = await deploy();
    await writeFile(join(store, "snapshots", "index.markdown"), "# T\n\n## A\n\ntext\n");
    await writeFile(join(store, "snapshots", "C#.markdown"), "# T\n\n## A\n\ntext\n");
    const report = await engine.generate({
      config: configOf({
        v: 1,
        sources: [
          { from: { kind: "file", dir: "snapshots", glob: "*.markdown" }, concept: "{stem}" },
          {
            from: { kind: "file", path: "snapshots/service-b/limits.markdown" },
            concept: ".hidden/x",
          },
        ],
      }),
    });
    expect(report.concepts).toEqual([]);
    expect(report.problems.map((p) => p.detail).join("\n")).toMatch(
      /contains '#'[\s\S]*reserved file name[\s\S]*hidden directory/,
    );
  });
});
