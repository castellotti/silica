import type { ChangeSet, FactSpec } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { OkfStore } from "../src/store.ts";
import { applyChangeToConcept, applyLogEntry } from "../src/write.ts";
import { defaultConfig, md, tempBundle } from "./helpers.ts";

const config = defaultConfig();

const SOURCE = {
  id: "readme",
  resource: "snapshots/readme.markdown",
  title: "The README",
  recipe: { kind: "file", path: "snapshots/readme.markdown" },
} as const;

function change(spec: FactSpec, value: string, extra: Partial<ChangeSet> = {}): ChangeSet {
  return { store: "main", concept: "c", op: "update-fact", fact: spec, value, ...extra };
}

function apply(c: ChangeSet, previous: string | null): string {
  const next = applyChangeToConcept(c, previous, config);
  if (next === undefined) throw new Error("no edit");
  return next;
}

const spec = (section: string, id = "s"): FactSpec => ({ id, at: { section } });
const head = (...facts: string[]) =>
  md("---", "type: T", "x-silica:", "  v: 1", "  facts:", ...facts, "---", "");

describe("writing edge cases", () => {
  it("fills an empty section between two headings", () => {
    const previous = md(
      head("    - id: s", "      at: { section: One }"),
      "# One",
      "# Two",
      "",
      "y",
    );
    const next = apply(change(spec("One"), "Text."), previous);
    expect(next).toContain("# One\n\nText.\n\n# Two\n\ny");
  });

  it("keeps the blank lines and footnote definitions after a last section", () => {
    const previous = md(
      head("    - id: s", "      at: { section: Related }"),
      "# Related",
      "",
      "- a",
      "",
      "",
      "[^wp]: Wikipedia",
    );
    const next = apply(change(spec("Related"), "- a\n- b"), previous);
    expect(next).toContain("# Related\n\n- a\n- b\n\n\n[^wp]: Wikipedia\n");
  });

  it("adds a section at the level of the top-level sections, not that of the last sub-section", () => {
    const previous = md(
      head("    - id: s", "      at: { section: One }"),
      "# Title",
      "",
      "## One",
      "",
      "a",
      "",
      "### Inner",
      "",
      "b",
    );
    const next = apply(change(spec("Two", "t"), "c", { op: "create-fact" }), previous);
    expect(next).toContain("### Inner\n\nb\n\n## Two\n\nc\n");
  });

  it("works on a file with no final newline", () => {
    const previous = `${head("    - id: s", "      at: { section: One }")}# One\n\nold`;
    expect(apply(change(spec("One"), "new"), previous)).toBe(previous.replace("old", "new"));
  });

  it("adds a section to a concept with no body", () => {
    const previous = md("---", "type: T", "---");
    const next = apply(change(spec("One"), "Text.", { op: "create-fact" }), previous);
    expect(next).toMatch(/\n---\n\n## One\n\nText\.\n$/);
  });

  it("puts a reference after a blank line when the value ends in code", () => {
    const previous = md(head("    - id: s", "      at: { section: One }"), "# One", "", "old");
    const next = apply(change(spec("One"), "    npm start", { source: SOURCE }), previous);
    expect(next).toContain("# One\n\n    npm start\n\n[^readme]\n");
    expect(next.trimEnd().endsWith("[^readme]: The README")).toBe(true);
  });

  it("replaces the whole body of a concept and keeps its definitions", () => {
    const previous = md("---", "type: T", "---", "", "Old body.[^a]", "", "[^a]: A");
    const next = apply(
      change({ id: "body", at: { body: true } }, "New body.", { op: "create-fact" }),
      previous,
    );
    expect(next).toContain("New body.[^a]\n\n[^a]: A\n");
    expect(next).toContain("x-silica:");
  });

  it("refuses to write into a code block that is not closed", () => {
    const previous = md(
      head("    - id: b", "      at: { codeblock: { section: Build, index: 0 } }"),
      "# Build",
      "",
      "```bash",
      "npm run build",
    );
    const at = { codeblock: { section: "Build", index: 0 } };
    expect(() => applyChangeToConcept(change({ id: "b", at }, "x"), previous, config)).toThrow(
      /not closed/,
    );
  });

  it("adds a code block to a section that has none", () => {
    const previous = md(
      head("    - id: b", "      at: { codeblock: { section: Build, index: 0 } }"),
      "# Build",
      "",
      "Text.",
    );
    const at = { codeblock: { section: "Build", index: 0 } };
    const next = apply(change({ id: "b", at }, "make"), previous);
    expect(next).toContain("# Build\n\nText.\n\n```\nmake\n```\n");
  });

  it("refuses code that would end the block it is written into", () => {
    const previous = md(
      head("    - id: b", "      at: { codeblock: { section: Build, index: 0 } }"),
      "# Build",
      "",
      "```",
      "old",
      "```",
    );
    const at = { codeblock: { section: "Build", index: 0 } };
    expect(() =>
      applyChangeToConcept(change({ id: "b", at }, "a\n```\nb"), previous, config),
    ).toThrow(/end the code block/);
  });
});

describe("a written store is a valid store", () => {
  it("passes the conformance check after a concept is created and then changed", async () => {
    const root = await tempBundle({ "index.md": "# Index\n" });
    const store = new OkfStore({ id: "s", root });
    const stamp = {
      by: "silica/0.1.0",
      at: "2026-11-15T10:00:00Z",
      generated: true,
      verified: true,
    };
    const create: ChangeSet = {
      store: "s",
      concept: "svc/a",
      op: "create-concept",
      newConcept: { type: "Service", title: "a", description: "Service a." },
      fact: {
        id: "run",
        at: { section: "Run" },
        source: "readme",
        mode: "derived",
        extract: { kind: "whole" },
      },
      value: "Run it.",
      source: SOURCE,
      stamp,
    };
    const [first] = await store.applyChanges([create]);
    expect(first?.previous).toBeNull();
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname, join } = await import("node:path");
    await mkdir(dirname(join(root, "svc/a.md")), { recursive: true });
    await writeFile(join(root, "svc/a.md"), first?.next ?? "");
    await mkdir(join(root, "snapshots"), { recursive: true });
    await writeFile(join(root, "snapshots/readme.markdown"), "Run it.\n");

    const second = await store.applyChanges([
      {
        store: "s",
        concept: "svc/a",
        op: "create-fact",
        fact: { id: "stop", at: { section: "Stop" } },
        value: "Stop it.",
        source: SOURCE,
        stamp: { by: "silica/0.1.0", at: "2026-11-16T10:00:00Z", verified: true },
      },
    ]);
    await writeFile(join(root, "svc/a.md"), second[0]?.next ?? "");
    const check = await store.check();
    expect(check.errors).toEqual([]);
    expect(await store.getFact("svc/a#stop")).toMatchObject({
      state: "present",
      value: expect.stringContaining("Stop it.[^readme]"),
    });
    expect(await store.getFact("svc/a#run")).toMatchObject({ mode: "derived", sourceId: "readme" });
  });
});

describe("review fixes", () => {
  const withSource = (previous: string) =>
    apply(change(spec("One"), "Text.", { source: SOURCE }), previous);

  it("adds a source to an inline empty list and keeps it inline", () => {
    const previous = md(
      "---",
      "type: T",
      "sources: []",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: s",
      "      at: { section: One }",
      "---",
      "",
      "# One",
      "",
      "old",
    );
    const next = withSource(previous);
    expect(next).toMatch(/^sources: \[ \{.*\} \]$/m);
    expect(next).toContain("resource: snapshots/readme.markdown");
  });

  it("fills in an x-silica key that has no value", () => {
    const previous = md("---", "type: T", "x-silica:", "---", "", "# One", "", "old");
    const next = apply(
      change({ id: "s", at: { section: "One" }, source: "readme" }, "Text.", {
        op: "create-fact",
        source: SOURCE,
      }),
      previous,
    );
    expect(next).toContain("v: 1");
    expect(next).toContain("id: s");
  });

  it("writes into a heading that is the last line, with no final newline", () => {
    const previous = `${head("    - id: s", "      at: { section: One }")}# One`;
    const next = apply(change(spec("One"), "Text."), previous);
    expect(next.match(/# One/g)).toHaveLength(1);
    expect(next.endsWith("# One\n\nText.\n")).toBe(true);
  });

  it("leaves one blank line between an empty section and the next heading", () => {
    const previous = md(head("    - id: s", "      at: { section: One }"), "# One", "", "# Two");
    expect(apply(change(spec("One"), "Text."), previous)).toContain("# One\n\nText.\n\n# Two");
  });

  it("does not add a blank line to a code block whose value ends in a newline", () => {
    const previous = md(
      head("    - id: b", "      at: { codeblock: { section: Build, index: 0 } }"),
      "# Build",
      "",
      "```sh",
      "old",
      "```",
    );
    const at = { codeblock: { section: "Build", index: 0 } };
    const next = apply(change({ id: "b", at }, "new\n"), previous);
    expect(next).toContain("```sh\nnew\n```");
  });

  it("puts a log bullet below a date heading's blank line with the others", () => {
    const next = applyLogEntry("# Log\n\n## 2026-11-15\n\n* **Update**: a\n", "2026-11-15", {
      kind: "Update",
      text: "b",
    });
    expect(next).toBe("# Log\n\n## 2026-11-15\n\n* **Update**: b\n* **Update**: a\n");
  });

  it("writes no log entry for a change that alters nothing", async () => {
    const root = await tempBundle({
      "c.md": md(head("    - id: s", "      at: { section: One }"), "# One", "", "Text."),
    });
    const store = new OkfStore({ id: "s", root });
    const edits = await store.applyChanges([
      change(spec("One"), "Text.", {
        stamp: { by: "silica", at: "2026-11-15T10:00:00Z" },
        log: { kind: "Update", text: "x" },
      }),
    ]);
    expect(edits).toEqual([]);
  });
});

describe("attestation provenance survives a write and a read", () => {
  it("writes ref and said into the fact entry and reads them back unchanged", async () => {
    const root = await tempBundle({ "index.md": "# Index\n" });
    const store = new OkfStore({ id: "s", root });
    const attest = {
      by: "human:alex",
      at: "2026-11-15T00:00:00Z",
      expires: "2027-05-01T00:00:00Z",
      ref: "chat://team-notes/42#m-7",
      said: 'The build server moved to the second rack in March.\n"Rack 2", not: rack #1 — really.',
    };
    const [edit] = await store.applyChanges([
      {
        store: "s",
        concept: "notes/build-server",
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
      },
    ]);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname, join } = await import("node:path");
    await mkdir(dirname(join(root, "notes/build-server.md")), { recursive: true });
    await writeFile(join(root, "notes/build-server.md"), edit?.next ?? "");
    expect((await store.check()).errors).toEqual([]);
    expect(await store.getFact("notes/build-server#build-server")).toMatchObject({
      mode: "attested",
      attest,
    });
  });
});
