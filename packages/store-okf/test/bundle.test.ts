import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isExcluded, loadBundle, readSnapshot } from "../src/bundle.ts";
import { brief, concept, md, tempBundle } from "./helpers.ts";

const SERVICE = concept(["type: Service", "title: Service A"], "# Run", "", "npm start");

describe("walk", () => {
  it("reads markdown concepts, skipping dot-directories, non-markdown and reserved files", async () => {
    const root = await tempBundle({
      "a.md": SERVICE,
      "sub/b.md": SERVICE,
      "sub/deeper/c.md": SERVICE,
      "sub/notes.txt": "not markdown",
      "sub/README.markdown": "# not a concept",
      ".git/x.md": "# hidden",
      ".hidden.md": "# hidden",
      "sub/.cache/y.md": "# hidden",
      "index.md": md("# Index"),
      "sub/log.md": md("# Directory Update Log", "", "## 2026-11-12", "* **Update**: x"),
    });
    const bundle = await loadBundle(root);
    expect([...bundle.concepts.keys()]).toEqual(["a", "sub/b", "sub/deeper/c"]);
    expect([...bundle.facts.keys()]).toEqual(["a#body", "sub/b#body", "sub/deeper/c#body"]);
    expect(brief(bundle.issues)).toEqual([]);
  });

  it("orders concepts by id, not by file name", async () => {
    const bundle = await loadBundle(await tempBundle({ "a-b.md": SERVICE, "a.md": SERVICE }));
    expect([...bundle.concepts.keys()]).toEqual(["a", "a-b"]);
  });

  it("reports markdown files whose extension is not lowercase", async () => {
    const bundle = await loadBundle(await tempBundle({ "a.md": SERVICE, "B.MD": SERVICE }));
    expect([...bundle.concepts.keys()]).toEqual(["a"]);
    expect(brief(bundle.issues)).toEqual(["warning file B.MD"]);
  });

  it("does not follow symbolic links", async () => {
    const outside = await tempBundle({
      "secret.md": concept(["type: Secret"], "outside the bundle"),
    });
    const root = await tempBundle({ "a.md": SERVICE });
    await symlink(join(outside, "secret.md"), join(root, "linked.md"));
    await symlink(outside, join(root, "linked-dir"));
    const bundle = await loadBundle(root);
    expect([...bundle.concepts.keys()]).toEqual(["a"]);
    expect(brief(bundle.issues)).toEqual(["warning file linked.md"]);
  });

  it("refuses a linked .silica directory and falls back to the default config", async () => {
    const outside = await tempBundle({
      "config.yaml": "sources: { allow: [{ kind: http, host: docs.example.com }] }\n",
    });
    const root = await tempBundle({ "a.md": SERVICE });
    await symlink(outside, join(root, ".silica"));
    const bundle = await loadBundle(root);
    expect(bundle.config.sources.allow).toEqual([]);
    expect(brief(bundle.issues)).toEqual(["error store-config .silica"]);
  });

  it("refuses a linked config file", async () => {
    const outside = await tempBundle({
      "config.yaml": "sources: { allow: [{ kind: http, host: docs.example.com }] }\n",
    });
    const root = await tempBundle({ "a.md": SERVICE });
    await mkdir(join(root, ".silica"));
    await symlink(join(outside, "config.yaml"), join(root, ".silica/config.yaml"));
    const bundle = await loadBundle(root);
    expect(bundle.config.sources.allow).toEqual([]);
    expect(brief(bundle.issues)).toEqual(["error file .silica/config.yaml"]);
  });

  it("reports unreadable files and keeps reading the rest", async () => {
    const root = await tempBundle({
      "a.md": SERVICE,
      "big.md": `${SERVICE}${"x".repeat(200)}`,
      "latin1.md": new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xe9, 0x0a]),
      "odd#name.md": SERVICE,
    });
    const bundle = await loadBundle(root, { maxFiles: 100, maxDepth: 8, maxFileBytes: 150 });
    expect([...bundle.concepts.keys()]).toEqual(["a"]);
    expect(brief(bundle.issues)).toEqual([
      "error file big.md",
      "error file latin1.md",
      "error concept-id odd#name.md",
    ]);
  });

  it("caps the number of files and the directory depth", async () => {
    const root = await tempBundle({
      "a.md": SERVICE,
      "b.md": SERVICE,
      "c.md": SERVICE,
      "d1/d2/d3/deep.md": SERVICE,
    });
    const bundle = await loadBundle(root, { maxFiles: 2, maxDepth: 2, maxFileBytes: 10_000 });
    expect([...bundle.concepts.keys()]).toEqual(["a", "b"]);
    expect(brief(bundle.issues)).toEqual(["error file d1/d2/d3", "error file "]);
  });

  it("hashes paths and contents of everything it reads", async () => {
    const files = { "a.md": SERVICE, ".silica/config.yaml": "format: okf\n" };
    const one = await loadBundle(await tempBundle(files));
    const same = await loadBundle(await tempBundle(files));
    const renamed = await loadBundle(
      await tempBundle({ "b.md": SERVICE, ".silica/config.yaml": "format: okf\n" }),
    );
    const edited = await loadBundle(await tempBundle({ ...files, "a.md": `${SERVICE}more\n` }));
    const config = await loadBundle(
      await tempBundle({ ...files, ".silica/config.yaml": "format: okf\n\n" }),
    );
    const ignored = await loadBundle(await tempBundle({ ...files, "notes.txt": "x" }));
    expect(same.contentHash).toBe(one.contentHash);
    expect(ignored.contentHash).toBe(one.contentHash);
    for (const other of [renamed, edited, config])
      expect(other.contentHash).not.toBe(one.contentHash);
  });
});

describe("store config", () => {
  it("applies defaults when there is no config", async () => {
    const bundle = await loadBundle(await tempBundle({ "a.md": SERVICE }));
    expect(bundle.config).toMatchObject({ format: "okf", role: "store", sources: { allow: [] } });
    expect(bundle.issues).toEqual([]);
  });

  it("reads the config", async () => {
    const bundle = await loadBundle(
      await tempBundle({
        "a.md": SERVICE,
        ".silica/config.yaml": "sources: { allow: [{ kind: http, host: docs.example.com }] }\n",
      }),
    );
    expect(bundle.config.sources.allow).toEqual([{ kind: "http", host: "docs.example.com" }]);
  });

  it.each([
    ["invalid YAML", "sources: [\n", "error store-config .silica/config.yaml"],
    ["an invalid value", "format: notion\n", "error store-config .silica/config.yaml format"],
  ])("reports %s and falls back to the defaults", async (_, text, issue) => {
    const bundle = await loadBundle(
      await tempBundle({
        "a.md": SERVICE,
        ".silica/config.yaml": `sources: { allow: [{ kind: http, host: docs.example.com }] }\n${text}`,
      }),
    );
    expect(bundle.config.sources.allow).toEqual([]);
    expect(brief(bundle.issues)).toEqual([issue]);
  });
});

describe("exclude", () => {
  const BROKEN = "no frontmatter at all\n";
  const config = (exclude: string) => `exclude: ${exclude}\n`;

  async function ids(files: Record<string, string>, exclude: string) {
    const bundle = await loadBundle(
      await tempBundle({ ".silica/config.yaml": config(exclude), ...files }),
    );
    return { ids: [...bundle.concepts.keys()], issues: brief(bundle.issues) };
  }

  it("skips markdown under an excluded directory, at any depth, without checking it", async () => {
    const r = await ids(
      { "a.md": SERVICE, "tools/b.md": BROKEN, "tools/deep/c.md": BROKEN, "d/e.md": SERVICE },
      "[tools]",
    );
    expect(r).toEqual({ ids: ["a", "d/e"], issues: [] });
  });

  it("matches whole segments: a longer name or a file with the same stem is still read", async () => {
    const r = await ids(
      {
        "tools.md": SERVICE,
        "tools-extra/a.md": SERVICE,
        "x/tools/b.md": SERVICE,
        "tools/c.md": BROKEN,
      },
      "[tools]",
    );
    expect(r.ids).toEqual(["tools", "tools-extra/a", "x/tools/b"]);
    expect(r.issues).toEqual([]);
  });

  it("excludes a nested path and leaves its siblings", async () => {
    const r = await ids({ "a/b/x.md": BROKEN, "a/c/y.md": SERVICE }, "[a/b]");
    expect(r.ids).toEqual(["a/c/y"]);
  });

  it("reads everything when the list is empty, and reports the same broken file", async () => {
    const r = await ids({ "tools/b.md": BROKEN }, "[]");
    expect(r.ids).toEqual(["tools/b"]);
    expect(r.issues).toContain("error okf-frontmatter tools/b.md");
  });

  it("never excludes the store config, and an invalid exclude is an error with defaults", async () => {
    const r = await ids({ "a.md": SERVICE, "tools/b.md": SERVICE }, "[.silica]");
    expect(r.issues).toEqual(["error store-config .silica/config.yaml exclude[0]"]);
    expect(r.ids).toEqual(["a", "tools/b"]);
  });

  it("still skips excluded paths when the config has an error elsewhere", async () => {
    const bundle = await loadBundle(
      await tempBundle({
        ".silica/config.yaml": "exclude: [tools]\nformat: notion\n",
        "a.md": SERVICE,
        "tools/b.md": BROKEN,
      }),
    );
    expect([...bundle.concepts.keys()]).toEqual(["a"]);
    expect(brief(bundle.issues)).toEqual(["error store-config .silica/config.yaml format"]);
  });

  it("reads everything when the exclude list itself is invalid", async () => {
    const r = await ids({ "a.md": SERVICE, "tools/b.md": SERVICE }, "[tools, /abs]");
    expect(r.ids).toEqual(["a", "tools/b"]);
    expect(r.issues).toEqual(["error store-config .silica/config.yaml exclude[1]"]);
  });

  it("does not change the content hash when only excluded files change", async () => {
    const root = await tempBundle({
      ".silica/config.yaml": config("[tools]"),
      "a.md": SERVICE,
      "tools/b.md": BROKEN,
    });
    const before = (await readSnapshot(root)).contentHash;
    await writeFile(join(root, "tools/b.md"), "other\n");
    expect((await readSnapshot(root)).contentHash).toBe(before);
  });
});

describe("isExcluded", () => {
  it.each([
    ["tools/a.md", ["tools"], true],
    ["tools", ["tools"], true],
    ["tools-x/a.md", ["tools"], false],
    ["x/tools/a.md", ["tools"], false],
    ["a/b/c.md", ["a/b"], true],
    ["a/bc/c.md", ["a/b"], false],
    ["a.md", [], false],
  ])("%s with %j is %s", (path, exclude, expected) => {
    expect(isExcluded(path, exclude)).toBe(expected);
  });
});

describe("reserved files", () => {
  async function issuesOf(files: Record<string, string>) {
    return brief((await loadBundle(await tempBundle(files))).issues);
  }

  it("accepts okf_version in the root index only", async () => {
    expect(
      await issuesOf({ "index.md": md("---", 'okf_version: "0.2"', "---", "# Items") }),
    ).toEqual([]);
    expect(await issuesOf({ "index.md": md("---", "type: Index", "---", "# Items") })).toEqual([
      "error okf-index index.md type",
    ]);
    expect(
      await issuesOf({ "sub/index.md": md("---", 'okf_version: "0.2"', "---", "# Items") }),
    ).toEqual(["error okf-index sub/index.md"]);
    expect(await issuesOf({ "index.md": md("---", "- a", "---") })).toEqual([
      "error okf-index index.md",
    ]);
    expect(await issuesOf({ "index.md": md("---", "a: [", "---") })).toEqual([
      "error okf-index index.md",
    ]);
  });

  it("requires ISO dates in log headings and tolerates log frontmatter", async () => {
    const log = (...lines: string[]) => ({
      "sub/log.md": md("# Directory Update Log", "", ...lines),
    });
    expect(await issuesOf(log("## 2026-11-12", "* **Update**: x"))).toEqual([]);
    expect(await issuesOf(log("## 12 November 2026", "## 2026-02-30", "### Details"))).toEqual([
      "error okf-log sub/log.md line 3",
      "error okf-log sub/log.md line 4",
    ]);
    expect(
      await issuesOf({
        "log.md": md("---", "type: Log", "---", "# Directory Update Log", "## 2026-11-12"),
      }),
    ).toEqual(["warning okf-log log.md"]);
  });

  it("never serves a reserved file as a concept", async () => {
    const bundle = await loadBundle(
      await tempBundle({
        "log.md": concept(["type: Log"], "## 2026-11-12"),
        "index.md": md("# Index"),
      }),
    );
    expect(bundle.concepts.size).toBe(0);
  });
});

describe("directory errors", () => {
  it("reports a directory it cannot read", async () => {
    const root = await tempBundle({ "a.md": SERVICE });
    await mkdir(join(root, "locked"));
    await writeFile(join(root, "locked/b.md"), SERVICE);
    const { chmod } = await import("node:fs/promises");
    await chmod(join(root, "locked"), 0o000);
    try {
      const bundle = await loadBundle(root);
      if (process.getuid?.() === 0) return; // root reads anything
      expect([...bundle.concepts.keys()]).toEqual(["a"]);
      expect(brief(bundle.issues)).toEqual(["error file locked"]);
    } finally {
      await chmod(join(root, "locked"), 0o755);
    }
  });
});
