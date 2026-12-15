import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeSet } from "@castellotti/core";
import { afterEach, describe, expect, it } from "vitest";
import { OkfStore } from "../src/store.ts";
import { ChangeError } from "../src/write.ts";
import { concept, git, md, tempBundle } from "./helpers.ts";

const A = concept(["type: Service", "title: Alpha"], "Alpha body.");
const B = concept(["type: Service", "title: Beta"], "Beta body.");

async function keys(store: OkfStore, query: string): Promise<string[]> {
  return (await store.search(query, 10)).map((h) => h.key);
}

describe("search within", () => {
  it("narrows the store's search to concepts within the prefixes", async () => {
    const root = await tempBundle({ "x/a.md": A, "y/a.md": A });
    const store = new OkfStore({ id: "s", root });
    expect(await keys(store, "alpha")).toEqual(["x/a#body", "y/a#body"]);
    expect((await store.search("alpha", 10, { within: ["y/"] })).map((h) => h.key)).toEqual([
      "y/a#body",
    ]);
  });
});

describe("snapshot", () => {
  it("answers revision, config, search and facts from one read, even after the files change", async () => {
    const root = await tempBundle({ "a.md": A });
    const store = new OkfStore({ id: "s", root });
    const snapshot = await store.snapshot();
    await writeFile(join(root, "b.md"), B);
    await rm(join(root, "a.md"));
    expect(snapshot.search("alpha", 5).map((h) => h.key)).toEqual(["a#body"]);
    expect(snapshot.search("alpha", 5, { within: ["b"] })).toEqual([]);
    expect(snapshot.getFact("a#body")?.value).toContain("Alpha body.");
    expect(snapshot.getFact("b#body")).toBeUndefined();
    expect(snapshot.listFacts().map((f) => f.key)).toEqual(["a#body"]);
    expect(snapshot.config.format).toBe("okf");
    expect(await store.revision()).not.toBe(snapshot.revision);
  });
});

describe("revision outside git", () => {
  it("is a content hash and follows edits", async () => {
    const root = await tempBundle({ "a.md": A });
    const store = new OkfStore({ id: "s", root });
    const first = await store.revision();
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await store.revision()).toBe(first);

    await writeFile(join(root, "b.md"), B);
    const second = await store.revision();
    expect(second).not.toBe(first);
    expect(await keys(store, "beta")).toEqual(["b#body"]);

    await rm(join(root, "b.md"));
    expect(await store.revision()).toBe(first);
    expect(await keys(store, "beta")).toEqual([]);
  });
});

describe("revision in git", () => {
  async function repo(): Promise<{ root: string; store: OkfStore }> {
    const root = await tempBundle({ "a.md": A });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    return { root, store: new OkfStore({ id: "s", root }) };
  }

  it("is the HEAD commit when the work tree is clean", async () => {
    const { root, store } = await repo();
    expect(await store.revision()).toBe(git(root, "rev-parse", "HEAD"));
  });

  it("adds a content hash while files differ from HEAD", async () => {
    const { root, store } = await repo();
    const head = git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "b.md"), B);
    const dirty = await store.revision();
    expect(dirty).toMatch(new RegExp(`^${head}\\+[0-9a-f]{64}$`));
    expect(await keys(store, "beta")).toEqual(["b#body"]);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "add b");
    const next = git(root, "rev-parse", "HEAD");
    expect(await store.revision()).toBe(next);
    expect(await keys(store, "beta")).toEqual(["b#body"]);
  });

  it("keeps the parsed bundle when a commit records the bytes already read", async () => {
    const { root, store } = await repo();
    await writeFile(join(root, "b.md"), B);
    const before = await store.getFact("b#body");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "add b");
    expect(await store.revision()).toBe(git(root, "rev-parse", "HEAD"));
    expect(await store.getFact("b#body")).toBe(before);
  });

  it("ignores committed symbolic links, which it does not read either", async () => {
    const root = await tempBundle({ "a.md": A });
    await symlink("a.md", join(root, "link.md"));
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    expect(await new OkfStore({ id: "s", root }).revision()).toBe(git(root, "rev-parse", "HEAD"));
  });

  it("counts gitignored files as changes", async () => {
    const root = await tempBundle({ "a.md": A, ".gitignore": "drafts/\n" });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    const store = new OkfStore({ id: "s", root });
    const head = git(root, "rev-parse", "HEAD");
    expect(await store.revision()).toBe(head);
    await mkdir(join(root, "drafts"));
    await writeFile(join(root, "drafts/b.md"), B);
    expect(await store.revision()).toMatch(new RegExp(`^${head}\\+[0-9a-f]{64}$`));
    expect(await keys(store, "beta")).toEqual(["drafts/b#body"]);
  });

  it("is the HEAD commit when the only tracked files outside the bundle are excluded", async () => {
    const root = await tempBundle({
      ".silica/config.yaml": "exclude: [tools]\n",
      "a.md": A,
      "tools/notes.md": "not a concept\n",
      "tools/deep/more.md": "not a concept either\n",
    });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    const store = new OkfStore({ id: "s", root });
    const head = git(root, "rev-parse", "HEAD");
    expect(await store.revision()).toBe(head);
    expect(await keys(store, "concept")).toEqual([]);
    // An edit to an excluded file is not a change to the bundle.
    await writeFile(join(root, "tools/notes.md"), "edited\n");
    expect(await store.revision()).toBe(head);
    // An edit outside it is.
    await writeFile(join(root, "a.md"), B);
    expect(await store.revision()).toMatch(new RegExp(`^${head}\\+[0-9a-f]{64}$`));
  });

  it("without exclude, the same tracked files would not match HEAD", async () => {
    const root = await tempBundle({
      "a.md": A,
      "tools/notes.md": "not a concept\n",
    });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    await writeFile(join(root, "tools/notes.md"), "edited\n");
    const head = git(root, "rev-parse", "HEAD");
    expect(await new OkfStore({ id: "s", root }).revision()).toMatch(new RegExp(`^${head}\\+`));
  });

  it("compares the bytes read with HEAD, not with what the index claims", async () => {
    const { root, store } = await repo();
    const head = git(root, "rev-parse", "HEAD");
    git(root, "update-index", "--assume-unchanged", "a.md");
    await writeFile(join(root, "a.md"), B);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(await store.revision()).toMatch(new RegExp(`^${head}\\+`));
    // Staged but not committed is not HEAD either.
    git(root, "update-index", "--no-assume-unchanged", "a.md");
    git(root, "add", "-A");
    expect(await store.revision()).toMatch(new RegExp(`^${head}\\+`));
  });

  it("runs no command configured by the repository being read", async () => {
    const { root, store } = await repo();
    const marker = join(root, "..", `${root.split("/").at(-1)}-ran`);
    git(root, "config", "core.fsmonitor", `touch ${marker}`);
    git(root, "config", "filter.x.clean", `touch ${marker}`);
    await writeFile(join(root, ".gitattributes"), "*.md filter=x\n");
    await writeFile(join(root, "a.md"), A); // touched: git would re-check it
    await store.revision();
    await store.search("alpha", 5);
    await expect(access(marker)).rejects.toThrow();
  });

  it("reads a bundle in a subdirectory of a repository", async () => {
    const root = await tempBundle({ "README.md": "# repo", "kb/a.md": A });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    const store = new OkfStore({ id: "s", root: join(root, "kb") });
    expect(await store.revision()).toBe(git(root, "rev-parse", "HEAD"));
    // A change outside the bundle does not make it dirty.
    await writeFile(join(root, "other.txt"), "x");
    expect(await store.revision()).toBe(git(root, "rev-parse", "HEAD"));
    expect(await keys(store, "alpha")).toEqual(["a#body"]);
  });

  it("falls back to a content hash in a repository without commits", async () => {
    const root = await tempBundle({ "a.md": A });
    git(root, "init", "-q");
    expect(await new OkfStore({ id: "s", root }).revision()).toMatch(/^sha256:/);
  });

  describe("with GIT_* variables pointing elsewhere", () => {
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    afterEach(() => {
      for (const [k, v] of [
        ["GIT_DIR", saved.dir],
        ["GIT_WORK_TREE", saved.tree],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it("ignores them and asks the store's own repository", async () => {
      const { root, store } = await repo();
      const other = await repo();
      await writeFile(join(other.root, "dirty.md"), B);
      process.env.GIT_DIR = join(other.root, ".git");
      process.env.GIT_WORK_TREE = other.root;
      expect(await store.revision()).toBe(git(root, "rev-parse", "HEAD"));
    });
  });
});

describe("adapter", () => {
  it("shares one read between concurrent callers", async () => {
    const root = await tempBundle({ "a.md": A, "b.md": B });
    const store = new OkfStore({ id: "s", root });
    const results = await Promise.all([
      store.search("alpha", 5),
      store.search("beta", 5),
      store.getFact("a#body"),
      store.revision(),
    ]);
    expect(results[0].map((h) => h.key)).toEqual(["a#body"]);
    expect(results[1].map((h) => h.key)).toEqual(["b#body"]);
    expect(results[2]?.title).toBe("Alpha");
  });

  it("parses again only when the bytes change", async () => {
    const root = await tempBundle({ "a.md": A });
    const store = new OkfStore({ id: "s", root });
    const first = await store.getFact("a#body");
    expect(await store.getFact("a#body")).toBe(first);
    await writeFile(join(root, "a.md"), concept(["type: Service", "title: Alpha"], "Changed."));
    const changed = await store.getFact("a#body");
    expect(changed).not.toBe(first);
    expect(changed?.value).toBe("\nChanged.\n");
  });

  it("does not hang on a FIFO", async () => {
    const root = await tempBundle({ "a.md": A });
    await mkdir(join(root, ".silica"));
    execFileSync("mkfifo", [join(root, ".silica/config.yaml")]);
    execFileSync("mkfifo", [join(root, "pipe.md")]);
    const check = await new OkfStore({ id: "s", root }).check();
    expect(check.errors.map((e) => `${e.rule} ${e.file}`)).toEqual([
      "file .silica/config.yaml",
      "file pipe.md",
    ]);
  }, 5_000);

  it("applies the configured limits", async () => {
    const root = await tempBundle({ "a.md": A, "b.md": B });
    const store = new OkfStore({ id: "s", root, limits: { maxFiles: 1 } });
    expect((await store.check()).errors.map((e) => e.rule)).toEqual(["file"]);
    expect(await keys(store, "beta")).toEqual([]);
  });

  it("computes edits without writing, one per file, later changes seeing earlier ones", async () => {
    const root = await tempBundle({
      "a.md": md(
        "---",
        "type: T",
        "x-silica:",
        "  v: 1",
        "  facts:",
        "    - id: one",
        "      at: { section: One }",
        "    - id: two",
        "      at: { section: Two }",
        "---",
        "",
        "# One",
        "",
        "x",
        "",
        "# Two",
        "",
        "y",
      ),
      "log.md": md("---", "type: Log", "---", "", "# Log"),
    });
    const store = new OkfStore({ id: "s", root });
    const stamp = { by: "silica/0.1.0", at: "2026-11-15T10:00:00Z" };
    const change = (id: string, section: string, value: string): ChangeSet => ({
      store: "s",
      concept: "a",
      op: "update-fact",
      fact: { id, at: { section } },
      value,
      stamp,
      log: { kind: "Update", text: `Changed ${id}.` },
    });
    const edits = await store.applyChanges([
      change("one", "One", "x2"),
      change("two", "Two", "y2"),
    ]);
    expect(edits.map((e) => e.path).sort()).toEqual(["a.md", "log.md"]);
    const a = edits.find((e) => e.path === "a.md");
    expect(a?.next).toContain("# One\n\nx2\n\n# Two\n\ny2\n");
    const log = edits.find((e) => e.path === "log.md");
    expect(log?.next).toContain(
      "## 2026-11-15\n* **Update**: Changed two.\n* **Update**: Changed one.",
    );
    expect(await readFile(join(root, "a.md"), "utf8")).toContain("\nx\n");
  });

  it("gives no edit for a change that changes nothing, and rejects a malformed one", async () => {
    const root = await tempBundle({
      "a.md": md(
        "---",
        "type: T",
        "x-silica:",
        "  v: 1",
        "  facts:",
        "    - id: one",
        "      at: { section: One }",
        "---",
        "",
        "# One",
        "",
        "x",
      ),
    });
    const store = new OkfStore({ id: "s", root });
    const same: ChangeSet = {
      store: "s",
      concept: "a",
      op: "update-fact",
      fact: { id: "one", at: { section: "One" } },
      value: "x",
    };
    expect(await store.applyChange(same)).toEqual([]);
    await expect(store.applyChange({} as ChangeSet)).rejects.toThrow(ChangeError);
    await expect(store.applyChange({ ...same, concept: "../a" })).rejects.toThrow(/concept id/);
    await expect(store.applyChange({ ...same, concept: "missing" })).rejects.toThrow(
      /does not exist/,
    );
  });
});
