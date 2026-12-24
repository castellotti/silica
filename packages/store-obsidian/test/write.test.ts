import type { ChangeSet, FileEdit } from "@castellotti/core";
import { ChangeError } from "@castellotti/store-okf";
import { describe, expect, it } from "vitest";
import { SIDECAR_FILE, VaultStore } from "../src/index.ts";
import { fixtureCopy, read, sidecarOf, vaultWith, write } from "./helpers.ts";

const A = "Notes/Service A";
const STAMP = { by: "silica/0.0.0", at: "2026-11-17T09:00:00Z", verified: true };

function change(
  over: Partial<ChangeSet> & Pick<ChangeSet, "concept" | "fact" | "value">,
): ChangeSet {
  return { store: "v", op: "update-fact", ...over };
}

async function edits(root: string, ...changes: ChangeSet[]): Promise<FileEdit[]> {
  return new VaultStore({ id: "v", root }).applyChanges(changes);
}

function byPath(all: FileEdit[], path: string): FileEdit {
  const found = all.find((e) => e.path === path);
  if (!found) throw new Error(`no edit for ${path}: ${all.map((e) => e.path).join(", ")}`);
  return found;
}

/** Writes the edits to disk. */
async function apply(root: string, all: FileEdit[]): Promise<void> {
  await write(root, Object.fromEntries(all.map((e) => [e.path, e.next])));
}

const RUN_LOCALLY = { id: "run-locally", at: { section: "Run Locally" } } as const;

describe("a surgical write into the fixture vault", () => {
  it("replaces the content of the section and no other byte of the note", async () => {
    const root = await fixtureCopy();
    const before = await read(root, `${A}.md`);
    const all = await edits(
      root,
      change({
        concept: A,
        fact: {
          ...RUN_LOCALLY,
          source: "readme",
          mode: "derived",
          extract: { kind: "md-section", heading: "Running locally" },
        },
        value: "Start it with `npm start`. It listens on port 9090.",
      }),
    );
    const note = byPath(all, `${A}.md`);
    expect(note.previous).toBe(before);
    const head = before.slice(0, before.indexOf("Install the dependencies"));
    const tail = before.slice(before.indexOf("## Build"));
    expect(note.next).toBe(
      `${head}Start it with \`npm start\`. It listens on port 9090.\n\n${tail}`,
    );
    // The fact entry did not change, so neither did the sidecar.
    expect(all.map((e) => e.path)).toEqual([`${A}.md`]);
  });

  it("writes a frontmatter field as one line, and a code block as its content", async () => {
    const root = await fixtureCopy();
    const before = await read(root, `${A}.md`);
    const all = await edits(
      root,
      change({ concept: A, fact: { id: "port", at: { field: "port" } }, value: "9090" }),
      change({
        concept: A,
        fact: { id: "build-command", at: { codeblock: { section: "Build", index: 0 } } },
        value: "npm run build:prod",
      }),
    );
    const next = byPath(all, `${A}.md`).next;
    expect(next).toBe(
      before.replace("port: 8787", "port: 9090").replace("npm run build\n", "npm run build:prod\n"),
    );
  });

  it("puts a stamp, a recipe and a reference in the sidecar and nothing in the note", async () => {
    const root = await fixtureCopy();
    const all = await edits(
      root,
      change({
        concept: "Notes/Runbook",
        op: "create-fact",
        fact: {
          id: "contacts",
          at: { section: "Contacts" },
          source: "wiki",
          mode: "derived",
          extract: { kind: "whole" },
        },
        value: "The on-call rotation is in the pager schedule.",
        source: {
          id: "wiki",
          resource: "snapshots/contacts.txt",
          title: "Contacts page",
          recipe: { kind: "file", path: "snapshots/contacts.txt" },
        },
        stamp: STAMP,
        log: { kind: "Update", text: "changed contacts" },
      }),
    );
    expect(all.map((e) => e.path)).toEqual(["Notes/Runbook.md", SIDECAR_FILE]);
    const note = byPath(all, "Notes/Runbook.md").next;
    expect(note).toContain("The on-call rotation is in the pager schedule.");
    expect(note).not.toContain("[^");
    expect(note).not.toContain("silica");
    const entry = JSON.parse(byPath(all, SIDECAR_FILE).next).notes["Notes/Runbook"];
    expect(entry.sources.wiki).toEqual({ kind: "file", path: "snapshots/contacts.txt" });
    expect(entry.refs).toEqual([
      { id: "wiki", resource: "snapshots/contacts.txt", title: "Contacts page" },
    ]);
    expect(entry.facts.map((f: { id: string }) => f.id)).toEqual(["contacts"]);
    expect(entry.verified).toEqual({ by: "process:silica/0.0.0", at: "2026-11-17T09:00:00Z" });
    // The existing entry's other notes are kept as they were.
    expect(JSON.parse(byPath(all, SIDECAR_FILE).next).notes[A].facts).toHaveLength(3);
  });

  it("leaves a note alone when its section already says what the change says, links aside", async () => {
    const root = await vaultWith({
      "n.md": "# N\n\n## Link\n\nSee [[Runbook|the runbook]] for details.\n",
      ".silica/facts.json": sidecarOf({ n: { facts: [{ id: "link", at: { section: "Link" } }] } }),
    });
    const all = await edits(
      root,
      change({
        concept: "n",
        fact: { id: "link", at: { section: "Link" } },
        value: "See the runbook for details.",
      }),
    );
    expect(all).toEqual([]);
  });

  it("gives no edit for a change that alters nothing", async () => {
    const root = await fixtureCopy();
    expect(
      await edits(
        root,
        change({ concept: A, fact: { id: "port", at: { field: "port" } }, value: "8787" }),
      ),
    ).toEqual([]);
  });

  it("gives one edit for several changes to one note", async () => {
    const root = await fixtureCopy();
    const all = await edits(
      root,
      change({ concept: A, fact: { id: "port", at: { field: "port" } }, value: "1" }),
      change({ concept: A, fact: RUN_LOCALLY, value: "Changed." }),
    );
    expect(all).toHaveLength(1);
    expect(all[0]?.next).toContain("port: 1");
    expect(all[0]?.next).toContain("Changed.");
  });

  it("is read back as written once the edits are on disk", async () => {
    const root = await fixtureCopy();
    await apply(
      root,
      await edits(root, change({ concept: A, fact: RUN_LOCALLY, value: "Rewritten text." })),
    );
    const fact = await new VaultStore({ id: "v", root }).getFact(`${A}#run-locally` as never);
    expect(fact?.value?.trim()).toBe("Rewritten text.");
  });
});

describe("a new fact, a new note", () => {
  it("adds a new section after the last one", async () => {
    const root = await vaultWith({ "n.md": "# N\n\n## A\n\nText.\n" });
    const all = await edits(
      root,
      change({
        concept: "n",
        op: "create-fact",
        fact: { id: "b", at: { section: "B" } },
        value: "New text.",
      }),
    );
    expect(byPath(all, "n.md").next).toBe("# N\n\n## A\n\nText.\n\n## B\n\nNew text.\n");
    expect(byPath(all, SIDECAR_FILE).previous).toBeNull();
  });

  it("creates a note with flat frontmatter and a title", async () => {
    const root = await vaultWith({ "other.md": "x\n" });
    const all = await edits(
      root,
      change({
        concept: "Topics/New one",
        op: "create-concept",
        newConcept: { type: "Service", title: "New one" },
        fact: { id: "intro", at: { section: "Intro" } },
        value: "Hello.",
      }),
    );
    const text = byPath(all, "Topics/New one.md").next;
    expect(text.startsWith("---\ntitle: New one\ntype: Service\n---\n")).toBe(true);
    expect(text).toContain("Intro\n\nHello.");
    expect(byPath(all, "Topics/New one.md").previous).toBeNull();
  });

  it("keeps an attestation's ref and said in the sidecar and reads them back", async () => {
    const root = await vaultWith({ "other.md": "x\n" });
    const attest = {
      by: "human:alex",
      at: "2026-11-15T00:00:00Z",
      expires: "2027-05-01T00:00:00Z",
      ref: "chat://team-notes/42",
      said: "It moved in March.\nTo the second rack.",
    };
    await apply(
      root,
      await edits(
        root,
        change({
          concept: "Notes/Build server",
          op: "create-concept",
          newConcept: { type: "Note", title: "Build server" },
          fact: {
            id: "build-server",
            at: { section: "Build server" },
            source: "attestation",
            mode: "attested",
            attest,
          },
          value: "The build server is in the second rack.",
          source: { id: "attestation", resource: "attestation", recipe: { kind: "attested" } },
        }),
      ),
    );
    const store = new VaultStore({ id: "v", root });
    expect(await store.getFact("Notes/Build server#build-server")).toMatchObject({
      mode: "attested",
      attest,
      value: expect.stringContaining("second rack"),
    });

    // Promoted: checked against a file from now on, and the attestation is gone.
    await apply(
      root,
      await edits(
        root,
        change({
          concept: "Notes/Build server",
          fact: {
            id: "build-server",
            at: { section: "Build server" },
            source: "racks",
            mode: "derived",
            extract: { kind: "md-section", heading: "Build server" },
          },
          unset: ["attest"],
          cite: true,
          value: "The build server is in the second rack.",
          source: { id: "racks", resource: "racks.md", recipe: { kind: "file", path: "racks.md" } },
        }),
      ),
    );
    const promoted = await new VaultStore({ id: "v", root }).getFact(
      "Notes/Build server#build-server",
    );
    expect(promoted).toMatchObject({ mode: "derived", sourceId: "racks" });
    expect(promoted?.attest).toBeUndefined();
  });

  it("refuses a note that exists, one that does not, and one outside what Silica serves", async () => {
    const root = await vaultWith({
      "wiki/a.md": "# A\n",
      ".claude-obsidian.json": "{}\n",
      "outside.md": "# O\n",
    });
    const create = (concept: string) =>
      change({
        concept,
        op: "create-concept",
        newConcept: { type: "T", title: "T" },
        fact: { id: "f", at: { section: "S" } },
        value: "v",
      });
    await expect(edits(root, create("wiki/a"))).rejects.toThrow(/already exists/);
    await expect(edits(root, create("outside"))).rejects.toThrow(/outside/);
    await expect(
      edits(
        root,
        change({ concept: "wiki/missing", fact: { id: "f", at: { body: true } }, value: "v" }),
      ),
    ).rejects.toThrow(/does not exist/);
  });
});

describe("what a write refuses", () => {
  it("refuses to change the sidecar while it is invalid", async () => {
    const root = await vaultWith({ "n.md": "# N\n", ".silica/facts.json": "{" });
    await expect(
      edits(
        root,
        change({
          concept: "n",
          op: "create-fact",
          fact: { id: "f", at: { body: true } },
          value: "v",
        }),
      ),
    ).rejects.toBeInstanceOf(ChangeError);
  });

  it("refuses a source recipe that differs from the one on record, and a different resource", async () => {
    const root = await fixtureCopy();
    const source = (resource: string, path: string) => ({
      id: "readme",
      resource,
      recipe: { kind: "file" as const, path },
    });
    await expect(
      edits(
        root,
        change({
          concept: A,
          fact: RUN_LOCALLY,
          value: "x",
          source: source("snapshots/service-a/README.markdown", "other"),
        }),
      ),
    ).rejects.toThrow(/different recipe/);
    await expect(
      edits(
        root,
        change({
          concept: A,
          fact: RUN_LOCALLY,
          value: "x",
          source: source("elsewhere", "snapshots/service-a/README.markdown"),
        }),
      ),
    ).rejects.toThrow(/different resource/);
  });

  it("refuses a hand-edited sidecar entry of the wrong shape, and a note the walk would not read", async () => {
    const root = await vaultWith({
      "n.md": "# N\n",
      ".silica/facts.json": sidecarOf({ n: { facts: "oops" } }),
    });
    await expect(
      edits(
        root,
        change({
          concept: "n",
          op: "create-fact",
          fact: { id: "f", at: { body: true } },
          value: "v",
        }),
      ),
    ).rejects.toBeInstanceOf(ChangeError);
    await expect(
      edits(
        await vaultWith({ "n.md": "# N\n" }),
        change({
          concept: ".obsidian/x",
          op: "create-concept",
          newConcept: { type: "T", title: "T" },
          fact: { id: "f", at: { section: "S" } },
          value: "v",
        }),
      ),
    ).rejects.toThrow(/outside/);
  });

  it("refuses a field locus in a note with no frontmatter", async () => {
    const root = await vaultWith({ "n.md": "No frontmatter.\n" });
    await expect(
      edits(
        root,
        change({
          concept: "n",
          op: "create-fact",
          fact: { id: "f", at: { field: "x" } },
          value: "1",
        }),
      ),
    ).rejects.toThrow(/frontmatter/);
  });

  it("refuses an unknown fact on update and a known one on create", async () => {
    const root = await fixtureCopy();
    await expect(
      edits(root, change({ concept: A, fact: { id: "nope", at: { body: true } }, value: "v" })),
    ).rejects.toThrow(/no fact 'nope'/);
    await expect(
      edits(root, change({ concept: A, op: "create-fact", fact: RUN_LOCALLY, value: "v" })),
    ).rejects.toThrow(/already exists/);
  });
});
