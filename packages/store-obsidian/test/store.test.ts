import { describe, expect, it } from "vitest";
import { VaultStore } from "../src/index.ts";
import { fixtureCopy, git, read, sidecarOf, vaultWith, write } from "./helpers.ts";

const A = "Notes/Service A";

async function keys(store: VaultStore): Promise<string[]> {
  const out: string[] = [];
  for await (const f of store.listFacts()) out.push(f.key);
  return out;
}

describe("reading the fixture vault", () => {
  it("serves the facts the sidecar declares, and the body of notes it does not mention", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    expect(await keys(store)).toEqual([
      "Daily/2026-11-12#body",
      "Notes/Runbook#body",
      `${A}#build-command`,
      `${A}#port`,
      `${A}#run-locally`,
    ]);
  });

  it("reads each locus kind: a section, a frontmatter field and a code block", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    const get = async (id: string) => (await store.getFact(`${A}#${id}` as never))?.value;
    expect(await get("port")).toBe("8787");
    expect(await get("build-command")).toBe("npm run build");
    expect(await get("run-locally")).toContain("The server listens on port 8787.");
  });

  it("carries the recipe and the source reference from the sidecar", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    const fact = await store.getFact(`${A}#run-locally` as never);
    expect(fact).toMatchObject({
      mode: "derived",
      sourceId: "readme",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
      sourceRef: { id: "readme", resource: "snapshots/service-a/README.markdown" },
    });
  });

  it("serves a wikilink as the words a reader sees", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    expect((await store.getFact("Notes/Runbook#body" as never))?.value).toContain(
      "When Service A stops answering",
    );
    expect((await store.getFact("Daily/2026-11-12#body" as never))?.value).toContain(
      "Ask about the Runbook update.",
    );
  });

  it("does not read dot-directories or the inbox", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    expect((await keys(store)).some((k) => k.includes("Clipping"))).toBe(false);
    expect(await store.search("zebra migration clipping", 5)).toEqual([]);
  });

  it("finds a fact by the note's title, alias and words", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    expect((await store.search("svc-a port", 3))[0]?.key).toBe(`${A}#port`);
    expect((await store.search("on-call rotation", 3))[0]?.key).toBe("Notes/Runbook#body");
  });

  it("checks clean", async () => {
    const store = new VaultStore({ id: "v", root: await fixtureCopy() });
    expect(await store.check()).toMatchObject({ errors: [], warnings: [] });
    expect((await store.config()).format).toBe("obsidian");
    expect((await store.snapshot()).listings()).toEqual([]);
  });
});

describe("what a vault may look like", () => {
  it("reads a vault with no store config and no sidecar", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({ "Plain note.md": "Just text, no frontmatter.\n" }),
    });
    expect(await keys(store)).toEqual(["Plain note#body"]);
    expect((await store.config()).role).toBe("store");
    expect(await store.check()).toMatchObject({ errors: [], warnings: [] });
  });

  it("serves a note whose frontmatter is not valid YAML, and says so", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({ "Odd.md": "---\ntitle: [unclosed\n---\n\nStill served.\n" }),
    });
    expect(await keys(store)).toEqual(["Odd#body"]);
    const { warnings } = await store.check();
    expect(warnings.map((w) => `${w.rule} ${w.file}`)).toEqual(["vault-note Odd.md"]);
  });

  it("narrows a search to the notes within a folder, scoring as the whole vault does", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({
        "Garden/Tomatoes.md": "# Tomatoes\n\nWater tomato plants deeply.\n",
        "Garden Notes/Tomatoes.md": "# Tomatoes\n\nWater tomato plants daily.\n",
        "Kitchen/Tomatoes.md": "# Tomato sauce\n\nTomato tomato water.\n",
      }),
    });
    const whole = await store.search("water tomato", 10);
    expect(whole).toHaveLength(3);
    const scoped = await store.search("water tomato", 10, { within: ["Garden"] });
    expect(scoped.map((h) => h.key)).toEqual(["Garden/Tomatoes#body"]);
    expect(scoped[0]?.score).toBe(whole.find((h) => h.key === "Garden/Tomatoes#body")?.score);
    const snapshot = await store.snapshot();
    expect(snapshot.search("water tomato", 10, { within: ["Kitchen/"] }).map((h) => h.key)).toEqual(
      ["Kitchen/Tomatoes#body"],
    );
  });

  it("takes the title from the first heading when the frontmatter has none", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({ "x.md": "# Real Title\n\nText about quartz.\n" }),
    });
    expect(await store.search("real title", 1)).toHaveLength(1);
  });

  it("does not serve navigation notes (type: meta)", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({
        "index.md": "---\ntype: meta\ntitle: Index\n---\n\n- [[a]]\n",
        "a.md": "---\ntype: concept\n---\n\nA.\n",
      }),
    });
    expect(await keys(store)).toEqual(["a#body"]);
  });

  it("reports notes that share a name, since a wikilink to either is ambiguous", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({ "one/Same.md": "1\n", "two/same.md": "2\n" }),
    });
    expect((await store.check()).warnings.map((w) => w.file)).toEqual(["two/same.md"]);
  });

  it("reports a sidecar that is not JSON, one that names a missing note, and a bad fact entry", async () => {
    const root = await vaultWith({ "n.md": "# N\n\n## S\n\nText.\n", ".silica/facts.json": "{" });
    expect((await new VaultStore({ id: "v", root }).check()).errors.map((e) => e.rule)).toEqual([
      "sidecar",
    ]);
    await write(root, {
      ".silica/facts.json": sidecarOf({
        ghost: { facts: [] },
        n: { facts: [{ id: "BAD ID", at: { section: "S" } }] },
      }),
    });
    const { errors, warnings } = await new VaultStore({ id: "v", root }).check();
    expect(errors.map((e) => e.rule)).toEqual(["x-silica"]);
    expect(warnings.map((w) => `${w.rule} ${w.path}`)).toContain("sidecar notes.ghost");
  });

  it("warns about a locus that is not in the note", async () => {
    const root = await vaultWith({
      "n.md": "# N\n\n## S\n\nText.\n",
      ".silica/facts.json": sidecarOf({
        n: { facts: [{ id: "gone", at: { section: "Missing" } }] },
      }),
    });
    const { warnings } = await new VaultStore({ id: "v", root }).check();
    expect(warnings.map((w) => w.rule)).toContain("fact-locus");
  });

  it("does not walk what is out of scope, so it cannot hit the limits", async () => {
    const store = new VaultStore({
      id: "v",
      root: await vaultWith({
        "wiki/a.md": "A.\n",
        ".claude-obsidian.json": "{}\n",
        "raw/1.md": "1\n",
        "raw/2.md": "2\n",
      }),
      limits: { maxFiles: 1 },
    });
    expect(await keys(store)).toEqual(["wiki/a#body"]);
    expect((await store.check()).errors).toEqual([]);
  });

  it("reads only wiki/ in a claude-obsidian vault, and everything otherwise", async () => {
    const files = {
      "wiki/concepts/a.md": "---\ntype: concept\n---\n\nIn the wiki.\n",
      "notes/b.md": "Outside the wiki.\n",
    };
    const plain = new VaultStore({ id: "v", root: await vaultWith(files) });
    expect(await keys(plain)).toEqual(["notes/b#body", "wiki/concepts/a#body"]);
    const claude = new VaultStore({
      id: "v",
      root: await vaultWith({ ...files, ".claude-obsidian.json": '{"role":"vault"}\n' }),
    });
    expect(await keys(claude)).toEqual(["wiki/concepts/a#body"]);
  });
});

describe("the revision", () => {
  it("is a content hash outside git, and changes when a note or the sidecar does", async () => {
    const root = await fixtureCopy();
    const store = new VaultStore({ id: "v", root });
    const first = await store.revision();
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await store.revision()).toBe(first);
    await write(root, { "Notes/Runbook.md": `${await read(root, "Notes/Runbook.md")}\nmore\n` });
    const second = await store.revision();
    expect(second).not.toBe(first);
    await write(root, { ".silica/facts.json": `${await read(root, ".silica/facts.json")}\n` });
    expect(await store.revision()).not.toBe(second);
  });

  it("does not change when only the inbox does", async () => {
    const root = await fixtureCopy();
    const store = new VaultStore({ id: "v", root });
    const first = await store.revision();
    await write(root, { "inbox/New.md": "something\n" });
    expect(await store.revision()).toBe(first);
  });

  it("is the commit when the files read are the commit's, and the commit plus a hash after an edit", async () => {
    const root = await fixtureCopy();
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "initial");
    const head = git(root, "rev-parse", "HEAD");
    const store = new VaultStore({ id: "v", root });
    expect(await store.revision()).toBe(head);
    await write(root, { "Notes/Runbook.md": "changed\n" });
    expect(await store.revision()).toMatch(new RegExp(`^${head}\\+[0-9a-f]{64}$`));
  });
});
