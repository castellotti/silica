import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeSet, FactSpec } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { applyChangeToConcept, applyLogEntry, ChangeError } from "../src/write.ts";
import { defaultConfig, FIXTURE_STORE, md } from "./helpers.ts";

const config = defaultConfig();
const PIN = {
  sha256: "a".repeat(64),
  rev: "sha256:bbbb",
  at: "2026-11-15T10:00:00Z",
  fact: "c".repeat(64),
};

const fixture = (path: string) => readFile(join(FIXTURE_STORE, path), "utf8");

function change(spec: FactSpec, value: string, extra: Partial<ChangeSet> = {}): ChangeSet {
  return { store: "main", concept: "c", op: "update-fact", fact: spec, value, ...extra };
}

function apply(c: ChangeSet, previous: string | null): string {
  const next = applyChangeToConcept(c, previous, config);
  if (next === undefined) throw new Error("no edit");
  return next;
}

/** Lines of `next` that are not in `previous`, and the other way round. */
function diff(previous: string, next: string): { added: string[]; removed: string[] } {
  const a = previous.split("\n");
  const b = next.split("\n");
  const count = (lines: string[]) => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  const out = (x: Map<string, number>, y: Map<string, number>) =>
    [...x].flatMap(([l, n]) => Array<string>(Math.max(0, n - (y.get(l) ?? 0))).fill(l));
  return { added: out(cb, ca), removed: out(ca, cb) };
}

const SOURCE = {
  id: "readme",
  resource: "snapshots/readme.md",
  title: "The README",
  recipe: { kind: "file", path: "snapshots/readme.md" },
} as const;

describe("pins", () => {
  it("adds a pin to a block entry, touching nothing else", async () => {
    const previous = await fixture("services/service-a.md");
    const spec: FactSpec = {
      id: "port",
      at: { field: "port" },
      source: "config",
      mode: "derived",
      extract: { kind: "json-pointer", pointer: "/server/port" },
      pin: PIN,
    };
    const next = apply(change(spec, "8787", { concept: "services/service-a" }), previous);
    expect(diff(previous, next)).toEqual({
      added: [
        `      pin: { sha256: "${PIN.sha256}", rev: "${PIN.rev}", at: "${PIN.at}", fact: "${PIN.fact}" }`,
      ],
      removed: [],
    });
    // Everything before and after the new line is the original, byte for byte.
    const lines = next.split("\n");
    const at = lines.findIndex((l) => l.startsWith("      pin:"));
    lines.splice(at, 1);
    expect(lines.join("\n")).toBe(previous);
  });

  it("replaces a block-style pin with a flow-style one and keeps the rest", async () => {
    const previous = await fixture("services/service-b.md");
    const spec: FactSpec = {
      id: "rate-limit",
      at: { section: "Rate limit" },
      source: "limits",
      mode: "pinned",
      extract: { kind: "md-section", heading: "Rate limiting" },
      pin: { sha256: "d".repeat(64), at: PIN.at, fact: PIN.fact },
    };
    const next = apply(
      change(spec, "Each client may send up to 100 requests per minute, with bursts of 20.", {
        concept: "services/service-b",
      }),
      previous,
    );
    const d = diff(previous, next);
    expect(d.removed).toEqual([
      "      pin:",
      "        sha256: 73b7814ee12b1c2025a3cc6f44f0e0ac26404f3c58498853e89ded2499be6a33",
      '        at: "2026-11-01T10:00:00Z"',
      "        fact: 0385944a1b9d248fcbd039ada5f0dfe427fea7d70533c8ae80f21a36d4dd49ef",
    ]);
    expect(d.added).toHaveLength(1);
    expect(d.added[0]).toContain(`sha256: "${"d".repeat(64)}"`);
  });

  it("is a no-op when the entry already says the same", async () => {
    const previous = md(
      "---",
      "type: T",
      "x-silica:",
      "  v: 1",
      "  sources:",
      "    s: { kind: file, path: a.md }",
      "  facts:",
      "    - id: f",
      "      at: { section: A }",
      "      source: s",
      "      mode: pinned",
      "      extract: { kind: whole }",
      `      pin: { sha256: "${PIN.sha256}", rev: "${PIN.rev}", at: "${PIN.at}", fact: "${PIN.fact}" }`,
      "---",
      "",
      "# A",
      "",
      "Text 42.",
    );
    const spec: FactSpec = {
      id: "f",
      at: { section: "A" },
      source: "s",
      mode: "pinned",
      extract: { kind: "whole" },
      pin: PIN,
    };
    expect(applyChangeToConcept(change(spec, "Text 42."), previous, config)).toBeUndefined();
  });

  it("keeps comments, unknown keys, key order and the other facts", () => {
    const previous = md(
      "---",
      "type: T # the type",
      "x-custom: [1, 2]",
      "x-silica:",
      "  v: 1",
      "  # recipes",
      "  sources:",
      "    s: { kind: file, path: a.md }",
      "  facts:",
      "    # first",
      "    - id: f",
      "      at: { section: A }",
      "      source: s",
      "      mode: derived",
      "      extract: { kind: whole }",
      "",
      "    # second",
      "    - id: g",
      "      at: { section: B }",
      "      note: kept",
      "---",
      "",
      "# A",
      "",
      "Text.",
      "",
      "# B",
      "",
      "_Not found._",
    );
    const spec: FactSpec = {
      id: "f",
      at: { section: "A" },
      source: "s",
      mode: "derived",
      extract: { kind: "whole" },
      pin: PIN,
    };
    const next = apply(change(spec, "Text."), previous);
    expect(diff(previous, next).removed).toEqual([]);
    expect(next).toContain("# recipes");
    expect(next).toContain("# first");
    expect(next).toContain("# second");
    expect(next).toContain("      note: kept");
    expect(next).toContain("type: T # the type");
  });

  it("matches a key exactly: project is not project_key", () => {
    const previous = md(
      "---",
      "type: T",
      "project_key: old",
      "project: old",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: p",
      "      at: { field: project }",
      "---",
      "",
      "# A",
    );
    const next = apply(change({ id: "p", at: { field: "project" } }, "new"), previous);
    expect(next).toContain("project_key: old");
    expect(next).toContain("project: new");
    expect(diff(previous, next)).toEqual({ added: ["project: new"], removed: ["project: old"] });
  });
});

describe("locus values", () => {
  const base = (extra: string[] = []) =>
    md(
      "---",
      "type: Service",
      "title: S",
      "sources:",
      "  - id: readme",
      "    resource: snapshots/readme.md",
      "x-silica:",
      "  v: 1",
      "  sources:",
      "    readme: { kind: file, path: snapshots/readme.md }",
      "  facts:",
      "    - id: run",
      "      at: { section: Run }",
      "      source: readme",
      "      mode: derived",
      "      extract: { kind: md-section, heading: Run }",
      ...extra,
      "---",
      "",
      "# S",
      "",
      "## Run",
      "",
      "Old text.[^readme]",
      "",
      "## Other",
      "",
      "Untouched.",
      "",
      "[^readme]: The README",
    );
  const spec: FactSpec = {
    id: "run",
    at: { section: "Run" },
    source: "readme",
    mode: "derived",
    extract: { kind: "md-section", heading: "Run" },
  };

  it("replaces only the locus content and keeps its footnote reference", () => {
    const previous = base();
    const next = apply(change(spec, "New text."), previous);
    expect(diff(previous, next)).toEqual({
      added: ["New text.[^readme]"],
      removed: ["Old text.[^readme]"],
    });
  });

  it("does nothing when the value only differs by footnotes", () => {
    expect(applyChangeToConcept(change(spec, "Old text."), base(), config)).toBeUndefined();
  });

  it("writes provenance as a footnote: a reference and a definition, never prose", () => {
    const previous = md(
      "---",
      "type: T",
      "---",
      "",
      "# T",
      "",
      "## Run",
      "",
      "_Not found._",
      "",
      "## Other",
      "",
      "Other.",
    );
    const next = apply(
      change(
        {
          id: "run",
          at: { section: "Run" },
          source: "readme",
          mode: "derived",
          extract: { kind: "whole" },
        },
        "Run it.",
        { op: "create-fact", source: SOURCE },
      ),
      previous,
    );
    expect(next).toContain("Run it.[^readme]\n");
    expect(next.trimEnd().endsWith("[^readme]: The README")).toBe(true);
    expect(next).toContain("sources:\n  - id: readme");
    expect(next).toContain("readme: { kind: file, path: snapshots/readme.md }");
    expect(next).not.toMatch(/Taken from|Source:/);
  });

  it("adds a new section after the last one, before the footnote definitions", () => {
    const previous = base();
    const next = apply(
      change(
        {
          id: "extra",
          at: { section: "Extra" },
          source: "readme",
          mode: "derived",
          extract: { kind: "whole" },
        },
        "More.",
        { op: "create-fact", source: SOURCE },
      ),
      previous,
    );
    expect(next).toContain("## Extra\n\nMore.[^readme]\n\n[^readme]: The README");
    expect(next).toContain("Untouched.\n\n## Extra");
    expect(diff(previous, next).removed).toEqual([]);
  });

  it("replaces a code block's content and nothing around it", () => {
    const previous = md(
      "---",
      "type: T",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: b",
      "      at: { codeblock: { section: Build, index: 0 } }",
      "---",
      "",
      "# Build",
      "",
      "```bash",
      "npm run build",
      "```",
      "",
      "After.",
    );
    const next = apply(
      change({ id: "b", at: { codeblock: { section: "Build", index: 0 } } }, "npm run build:all"),
      previous,
    );
    expect(diff(previous, next)).toEqual({
      added: ["npm run build:all"],
      removed: ["npm run build"],
    });
  });

  it("writes a number as a number and a string as a string", () => {
    const previous = md(
      "---",
      "type: T",
      "port: 1",
      "name: a",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: p",
      "      at: { field: port }",
      "    - id: n",
      "      at: { field: name }",
      "---",
      "",
      "# T",
    );
    const a = apply(change({ id: "p", at: { field: "port" } }, "8080"), previous);
    expect(a).toContain("port: 8080\n");
    const b = apply(change({ id: "n", at: { field: "name" } }, "8080"), previous);
    expect(b).toContain('name: "8080"');
  });

  it("keeps a CRLF file CRLF", () => {
    const previous = base().replace(/\n/g, "\r\n");
    const next = apply(change(spec, "New text."), previous);
    expect(next.replace(/\r\n/g, "")).not.toContain("\n");
    expect(next).toContain("New text.[^readme]\r\n");
  });
});

describe("creating", () => {
  it("creates a concept from a template, with its first fact", () => {
    const next = apply(
      {
        store: "main",
        concept: "services/service-c",
        op: "create-concept",
        newConcept: { type: "Service", title: "service-c", description: "About: service-c." },
        fact: {
          id: "run",
          at: { section: "Run" },
          source: "readme",
          mode: "derived",
          extract: { kind: "whole" },
          pin: PIN,
        },
        value: "Run it.",
        source: SOURCE,
        stamp: { by: "silica/0.1.0", at: "2026-11-15T10:00:00Z", generated: true, verified: true },
      },
      null,
    );
    expect(next).toMatch(
      /^---\ntype: Service\ntitle: service-c\ndescription: "About: service-c\."\n/,
    );
    expect(next).toContain("# service-c\n\n## Run\n\nRun it.[^readme]\n\n[^readme]: The README\n");
    expect(next).toContain('generated: { by: silica/0.1.0, at: "2026-11-15T10:00:00Z" }');
    expect(next).toContain(
      'verified:\n  - { by: "process:silica/0.1.0", at: "2026-11-15T10:00:00Z" }',
    );
  });

  it("replaces Silica's own latest verified entry and keeps others", () => {
    const previous = md(
      "---",
      "type: T",
      "verified:",
      '  - { by: "human:x", at: "2026-01-01T00:00:00Z" }',
      '  - { by: "process:silica/0.0.1", at: "2026-02-01T00:00:00Z" }',
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: a",
      "      at: { section: A }",
      "---",
      "",
      "## A",
      "",
      "Old.",
    );
    const next = apply(
      change({ id: "a", at: { section: "A" } }, "New.", {
        stamp: { by: "silica/0.1.0", at: "2026-11-15T10:00:00Z", verified: true },
      }),
      previous,
    );
    expect(next).toContain('{ by: "human:x", at: "2026-01-01T00:00:00Z" }');
    expect(next).toContain('{ by: "process:silica/0.1.0", at: "2026-11-15T10:00:00Z" }');
    expect(next).not.toContain("0.0.1");
  });

  it("refuses to change a source: sources are merge-only", () => {
    const previous = md(
      "---",
      "type: T",
      "sources:",
      "  - id: readme",
      "    resource: elsewhere.md",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: a",
      "      at: { section: A }",
      "---",
      "",
      "## A",
      "",
      "Old.",
    );
    expect(() =>
      applyChangeToConcept(
        change({ id: "a", at: { section: "A" } }, "New.", { source: SOURCE }),
        previous,
        config,
      ),
    ).toThrow(ChangeError);
  });

  it("refuses a create over an existing fact and an update of a missing one", () => {
    const previous = md(
      "---",
      "type: T",
      "x-silica:",
      "  v: 1",
      "  facts:",
      "    - id: a",
      "      at: { section: A }",
      "---",
      "",
      "## A",
      "",
      "x",
    );
    expect(() =>
      applyChangeToConcept(
        change({ id: "a", at: { section: "A" } }, "y", { op: "create-fact" }),
        previous,
        config,
      ),
    ).toThrow(/already exists/);
    expect(() =>
      applyChangeToConcept(change({ id: "b", at: { section: "B" } }, "y"), previous, config),
    ).toThrow(/no fact 'b'/);
  });
});

describe("log.md", () => {
  const entry = { kind: "Update", text: "Changed the run section." } as const;

  it("adds to an existing date group, newest first", async () => {
    const previous = await fixture("log.md");
    const next = applyLogEntry(previous, "2026-11-12", entry);
    expect(next).toContain(
      "## 2026-11-12\n* **Update**: Changed the run section.\n* **Update**: Added the service-b limits.",
    );
  });

  it("starts a group for a new date above the older ones", async () => {
    const previous = await fixture("log.md");
    const next = applyLogEntry(previous, "2026-11-15", entry);
    expect(next).toContain(
      "# Directory Update Log\n\n## 2026-11-15\n* **Update**: Changed the run section.\n\n## 2026-11-12",
    );
    expect(diff(previous, next).removed).toEqual([]);
  });

  it("creates the file when there is none", () => {
    expect(applyLogEntry(null, "2026-11-15", { kind: "Creation", text: "Created." })).toBe(
      "---\ntype: Log\n---\n\n# Update Log\n\n## 2026-11-15\n* **Creation**: Created.\n",
    );
  });
});

describe("promotion", () => {
  const attested = md(
    [
      "---",
      "title: Service",
      "sources:",
      "  - { id: word, resource: a person's word }",
      "x-silica:",
      "  v: 1",
      "  sources:",
      "    word: { kind: attested }",
      "  facts:",
      "    - id: retention",
      "      at: { section: Retention }",
      "      source: word",
      "      mode: attested",
      '      attest: { by: "human:alex", at: "2026-11-01T10:00:00Z", expires: "2027-11-01T00:00:00Z" }',
      "---",
      "",
      "# Retention",
      "",
      "Logs are kept for 30 days.",
      "",
    ].join("\n"),
  );
  const spec: FactSpec = {
    id: "retention",
    at: { section: "Retention" },
    source: "readme",
    mode: "derived",
    extract: { kind: "md-section", heading: "Retention" },
    pin: PIN,
  };

  it("drops the attestation and cites the source, keeping the value", () => {
    const next = apply(
      change(spec, "Logs are kept for 30 days.", {
        unset: ["attest"],
        cite: true,
        source: SOURCE,
      }),
      attested,
    );
    expect(next).not.toContain("attest:");
    expect(next).toContain("mode: derived");
    expect(next).toContain("Logs are kept for 30 days.[^readme]");
    expect(next).toContain("[^readme]: The README");
  });

  it("stops citing the old source, and drops its definition once nothing refers to it", () => {
    const cited = attested
      .replace("Logs are kept for 30 days.\n", "Logs are kept for 30 days.[^word]\n")
      .concat("\n[^word]: a person's word\n");
    const promoted = change(spec, "Logs are kept for 30 days.[^word]", {
      unset: ["attest"],
      cite: true,
      uncite: "word",
      source: SOURCE,
    });
    const next = apply(promoted, cited);
    expect(next).toContain("Logs are kept for 30 days.[^readme]\n");
    expect(next).not.toContain("[^word]");
    expect(next).toContain("[^readme]: The README");
    // `sources[]` is only ever added to.
    expect(next).toContain("id: word");

    // Referred to elsewhere in the file, the definition stays.
    const shared = cited.replace("# Retention", "Said once.[^word]\n\n# Retention");
    const kept = apply(promoted, shared);
    expect(kept).toContain("Logs are kept for 30 days.[^readme]\n");
    expect(kept).toContain("[^word]: a person's word");
  });

  it("refuses a change that both sets and removes a key, or removes one from a new fact", () => {
    expect(() =>
      apply(change(spec, "Logs are kept for 30 days.", { unset: ["pin"] }), attested),
    ).toThrow(ChangeError);
    expect(() =>
      apply(
        change({ ...spec, id: "other", at: { section: "Other" } }, "x", {
          op: "create-fact",
          unset: ["attest"],
        }),
        attested,
      ),
    ).toThrow(ChangeError);
  });
});
