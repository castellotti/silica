import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeSet } from "@silica/core";
import { afterEach, describe, expect, it } from "vitest";
import { OkfStore } from "../src/store.ts";
import { concept, git, tempBundle } from "./helpers.ts";

const A = concept(["type: Service", "title: Alpha"], "Alpha body.");
const B = concept(["type: Service", "title: Beta"], "Beta body.");

async function keys(store: OkfStore, query: string): Promise<string[]> {
  return (await store.search(query, 10)).map((h) => h.key);
}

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

  it("applies the configured limits", async () => {
    const root = await tempBundle({ "a.md": A, "b.md": B });
    const store = new OkfStore({ id: "s", root, limits: { maxFiles: 1 } });
    expect((await store.check()).errors.map((e) => e.rule)).toEqual(["file"]);
    expect(await keys(store, "beta")).toEqual([]);
  });

  it("is read-only", async () => {
    const store = new OkfStore({ id: "s", root: await tempBundle({ "a.md": A }) });
    await expect(store.applyChange({} as ChangeSet)).rejects.toThrow(/read-only/);
  });
});
