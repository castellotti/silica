import { factFingerprint } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { BODY_FACT_ID, parseConcept } from "../src/concept.ts";
import { brief, concept, defaultConfig, md, newIssues } from "./helpers.ts";

/** The path-and-message errors of a parse, for `toContainEqual`. */
function errorsOf(raw: ReturnType<typeof parse>["raw"]): string[] {
  return raw.filter((i) => i.severity === "error").map((i) => `${i.path}: ${i.message}`);
}

function parse(text: string, config = defaultConfig()) {
  const issues = newIssues();
  const c = parseConcept("services/service-a", "services/service-a.md", text, config, issues);
  return { c, issues: brief(issues.issues), raw: issues.issues };
}

const XS = (facts: string[], sources: string[] = []) => [
  "x-silica:",
  "  v: 1",
  ...(sources.length === 0 ? ["  sources: {}"] : ["  sources:", ...sources.map((s) => `    ${s}`)]),
  "  facts:",
  ...facts.map((f) => `    - ${f}`),
];

describe("frontmatter", () => {
  it("reads type, title, description, tags and aliases", () => {
    const { c, issues } = parse(
      concept(
        [
          "type: Service",
          "title: Service A",
          "description: Runs things.",
          "tags: [backend, http]",
          "aliases: svc-a",
        ],
        "Body.",
      ),
    );
    expect(issues).toEqual([]);
    expect(c).toMatchObject({
      type: "Service",
      title: "Service A",
      description: "Runs things.",
      tags: ["backend", "http"],
      aliases: ["svc-a"],
    });
  });

  it("derives the title from the file name when there is none", () => {
    expect(parse(concept(["type: Service"], "Body.")).c.title).toBe("service-a");
    expect(parse(concept(["type: Service", "title: '  '"], "Body.")).c.title).toBe("service-a");
  });

  it.each([
    ["no frontmatter", md("# Title", "", "Body."), "has no frontmatter block"],
    ["an unclosed block", md("---", "type: Service", "", "Body."), "is not closed"],
    ["invalid YAML", concept(["type: [Service"]), "not valid YAML"],
    ["a duplicate key", concept(["type: Service", "type: Other"]), "not valid YAML"],
    ["a collection key", concept(["type: Service", "? [a, b]", ": c"]), "must be a scalar"],
    ["a list", concept(["- type: Service"]), "must be a YAML mapping"],
    ["a scalar", concept(["just text"]), "must be a YAML mapping"],
    [
      "an alias bomb",
      concept([
        "type: Service",
        "a: &a [x, x, x, x, x, x, x, x, x, x]",
        "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
        "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
        "d: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
      ]),
      "not valid YAML",
    ],
  ])("reports %s and still serves the body", (_, text, message) => {
    const { c, raw } = parse(text);
    expect(raw).toContainEqual(
      expect.objectContaining({
        severity: "error",
        rule: "okf-frontmatter",
        message: expect.stringContaining(message),
      }),
    );
    expect(c.facts.map((f) => f.id)).toEqual([BODY_FACT_ID]);
    expect(c.facts[0]?.state).toBe("present");
  });

  it.each([
    ["missing", []],
    ["empty", ["type: ''"]],
    ["blank", ["type: '   '"]],
    ["not a string", ["type: [Service]"]],
  ])("requires a non-empty type (%s)", (_, fm) => {
    expect(parse(concept(fm, "Body.")).issues).toEqual([
      "error okf-type services/service-a.md type",
    ]);
  });

  it("keeps timestamps, explicit tags and merge keys as plain data", () => {
    const { c } = parse(
      concept(
        [
          "type: Service",
          "when: 2026-11-11T12:00:00Z",
          "blob: !!binary aGk=",
          "stamp: !!timestamp 2026-01-01",
          "<<: { merged: true }",
          "__proto__: { polluted: true }",
          ...XS([
            "{ id: when, at: { field: when } }",
            "{ id: blob, at: { field: blob } }",
            "{ id: stamp, at: { field: stamp } }",
            "{ id: merge, at: { field: '<<' } }",
            "{ id: proto, at: { field: __proto__ } }",
          ]),
        ],
        "Body.",
      ),
    );
    const values = Object.fromEntries(c.facts.map((f) => [f.id, f.value]));
    expect(values).toEqual({
      when: "2026-11-11T12:00:00Z",
      blob: "aGk=",
      stamp: "2026-01-01",
      merge: '{\n  "merged": true\n}',
      proto: '{\n  "polluted": true\n}',
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("loci", () => {
  const FM = (facts: string[]) => [
    "type: Service",
    "project: alpha",
    "project_key: ALPHA",
    "empty:",
    "count: 3",
    "list: [b, a]",
    "todo: _Not found._",
    ...XS(facts),
  ];
  const BODY = [
    "# Run Locally",
    "",
    "Start it with `npm start`.[^readme]",
    "",
    "```bash",
    "npm install",
    "```",
    "",
    "~~~",
    "npm start",
    "~~~",
    "",
    "## Notes",
    "",
    "Nested under Run Locally.",
    "",
    "# Owner",
    "",
    "_Not found._ [^readme]",
    "",
    "# Run Locally",
    "",
    "A second section with the same heading.",
    "",
    "# Run Locally",
    "",
    "A third.",
    "",
    "[^readme]: service-a README",
  ];

  function facts(...specs: string[]) {
    const { c, issues } = parse(concept(FM(specs), ...BODY));
    return { facts: Object.fromEntries(c.facts.map((f) => [f.id, f])), issues };
  }

  it("resolves a section up to the next heading of the same or a higher level", () => {
    const { facts: f } = facts("{ id: run, at: { section: Run Locally } }");
    expect(f.run?.state).toBe("present");
    expect(f.run?.value).toContain("Start it with `npm start`.[^readme]");
    expect(f.run?.value).toContain("Nested under Run Locally.");
    expect(f.run?.value).not.toContain("A second section");
  });

  it("matches a heading exactly, never by prefix or case", () => {
    const { facts: f, issues } = facts(
      "{ id: a, at: { section: Run } }",
      "{ id: b, at: { section: run locally } }",
    );
    expect(f.a?.state).toBe("absent");
    expect(f.b?.state).toBe("absent");
    expect(f.a?.value).toBeUndefined();
    expect(issues).toContain("warning fact-locus services/service-a.md x-silica.facts[0].at");
  });

  it("resolves the n-th fenced code block under a heading", () => {
    const { facts: f } = facts(
      "{ id: first, at: { codeblock: { section: Run Locally, index: 0 } } }",
      "{ id: second, at: { codeblock: { section: Run Locally, index: 1 } } }",
      "{ id: third, at: { codeblock: { section: Run Locally, index: 2 } } }",
      "{ id: nosection, at: { codeblock: { section: Missing, index: 0 } } }",
    );
    expect(f.first).toMatchObject({ state: "present", value: "npm install" });
    expect(f.second).toMatchObject({ state: "present", value: "npm start" });
    expect(f.third?.state).toBe("absent");
    expect(f.nosection?.state).toBe("absent");
  });

  it("matches frontmatter keys exactly, never by prefix", () => {
    const { facts: f } = facts(
      "{ id: project, at: { field: project } }",
      "{ id: key, at: { field: project_key } }",
      "{ id: proj, at: { field: proj } }",
      "{ id: inherited, at: { field: toString } }",
    );
    expect(f.project).toMatchObject({ state: "present", value: "alpha" });
    expect(f.key).toMatchObject({ state: "present", value: "ALPHA" });
    expect(f.proj?.state).toBe("absent");
    expect(f.inherited?.state).toBe("absent");
  });

  it("keeps infinities and NaN in their YAML spelling", () => {
    const { c } = parse(
      concept(
        [
          "type: Service",
          "limits: { max: .inf, min: -.inf, avg: .nan }",
          "x-silica: { v: 1, facts: [{ id: limits, at: { field: limits } }] }",
        ],
        "Body.",
      ),
    );
    expect(c.facts[0]).toMatchObject({
      state: "present",
      value: '{\n  "avg": ".nan",\n  "max": ".inf",\n  "min": "-.inf"\n}',
    });
  });

  it("serialises field values canonically", () => {
    const { facts: f } = facts(
      "{ id: empty, at: { field: empty } }",
      "{ id: count, at: { field: count } }",
      "{ id: list, at: { field: list } }",
    );
    expect(f.empty).toMatchObject({ state: "present", value: "" });
    expect(f.count).toMatchObject({ state: "present", value: "3" });
    expect(f.list).toMatchObject({ state: "present", value: '[\n  "b",\n  "a"\n]' });
  });

  it("tells a placeholder from a present value and an absent locus", () => {
    const { facts: f } = facts(
      "{ id: owner, at: { section: Owner } }",
      "{ id: todo, at: { field: todo } }",
      "{ id: gone, at: { section: Gone } }",
    );
    expect(f.owner?.state).toBe("placeholder");
    expect(f.owner?.value).toBeUndefined();
    expect(f.todo?.state).toBe("placeholder");
    expect(f.gone?.state).toBe("absent");
  });

  it("resolves the whole body", () => {
    const { facts: f } = facts("{ id: all, at: { body: true } }");
    expect(f.all?.value?.startsWith("\n# Run Locally")).toBe(true);
    expect(f.all?.value).toContain("[^readme]: service-a README");
    expect(f.all?.value).not.toContain("type: Service");
  });

  it("warns about duplicate headings once each", () => {
    const { issues } = facts("{ id: run, at: { section: Run Locally } }");
    expect(issues.filter((i) => i.includes("duplicate-heading"))).toEqual([
      "warning duplicate-heading services/service-a.md",
    ]);
  });

  it("warns about a fact with a value but no source", () => {
    expect(facts("{ id: run, at: { section: Run Locally } }").issues).toContain(
      "warning fact-source services/service-a.md x-silica.facts[0].source",
    );
    const attested = facts(
      "{ id: run, at: { section: Run Locally }, mode: attested, attest: { by: 'human:team-x', at: '2026-11-01T10:00:00Z', expires: '2027-11-01T10:00:00Z' } }",
    );
    expect(attested.issues).toContain(
      "warning fact-source services/service-a.md x-silica.facts[0].source",
    );
  });
});

describe("facts", () => {
  it("joins a fact to its recipe and its OKF source entry", () => {
    const { c, issues } = parse(
      concept(
        [
          "type: Service",
          "sources:",
          "  - { id: readme, resource: https://git.example.com/team-x/service-a, title: README }",
          ...XS(
            [
              "{ id: run, at: { section: Run }, source: readme, mode: derived, extract: { kind: whole } }",
            ],
            [
              "readme: { kind: git, repo: 'https://git.example.com/team-x/service-a', path: README.md }",
            ],
          ),
        ],
        "# Run",
        "",
        "npm start",
      ),
    );
    expect(issues).toEqual([]);
    expect(c.facts[0]).toEqual({
      key: "services/service-a#run",
      concept: "services/service-a",
      id: "run",
      title: "service-a",
      at: { section: "Run" },
      state: "present",
      value: "\nnpm start\n",
      sourceId: "readme",
      source: { kind: "git", repo: "https://git.example.com/team-x/service-a", path: "README.md" },
      sourceRef: {
        id: "readme",
        resource: "https://git.example.com/team-x/service-a",
        title: "README",
      },
      mode: "derived",
      extract: { kind: "whole" },
    });
  });

  it("serves a concept without x-silica as one body fact with no source", () => {
    const { c, issues } = parse(concept(["type: Guide"], "Some prose."));
    expect(issues).toEqual([]);
    expect(c.facts).toEqual([
      {
        key: "services/service-a#body",
        concept: "services/service-a",
        id: "body",
        title: "service-a",
        at: { body: true },
        state: "present",
        value: "\nSome prose.\n",
      },
    ]);
  });

  it("serves the body fact when the fact list is empty", () => {
    const { c } = parse(concept(["type: Guide", "x-silica: { v: 1, facts: [] }"], "Prose."));
    expect(c.facts.map((f) => f.id)).toEqual([BODY_FACT_ID]);
  });

  it("serves the body when the x-silica block cannot be read at all", () => {
    for (const block of ["x-silica: [1, 2]", "x-silica: { v: 2 }", "x-silica: { facts: [] }"]) {
      const { c, issues } = parse(concept(["type: Service", block], "Prose."));
      expect(issues).toContainEqual(
        expect.stringMatching(/^error x-silica services\/service-a.md/),
      );
      expect(c.facts.map((f) => f.id)).toEqual([BODY_FACT_ID]);
    }
  });

  describe("one invalid entry does not disable its siblings", () => {
    const good =
      "{ id: good, at: { section: Good }, source: s, mode: derived, extract: { kind: whole } }";
    const sources = ["s: { kind: file, path: a.txt }"];
    const body = "# Good\n\nValue.\n\n# Bad\n\nOther.";

    it("keeps valid facts and serves an invalid one as an unverifiable fact", () => {
      // `pinned` needs a pin, so this entry is invalid; its id and locus are still readable.
      const bad =
        "{ id: bad, at: { section: Bad }, source: s, mode: pinned, extract: { kind: whole } }";
      const { c, raw } = parse(concept(["type: Guide", ...XS([good, bad], sources)], body));
      expect(errorsOf(raw)).toContain("x-silica.facts[1].pin: is required when mode is pinned");
      expect(c.facts.map((f) => f.id)).toEqual(["good", "bad"]);
      expect(c.facts[0]).toMatchObject({ mode: "derived", sourceId: "s", state: "present" });
      expect(c.facts[1]).toMatchObject({ id: "bad", state: "present", value: "\nOther.\n" });
      expect(c.facts[1]?.mode).toBeUndefined();
      expect(c.facts[1]?.source).toBeUndefined();
      expect(c.facts[1]?.sourceId).toBeUndefined();
      expect(c.facts[1]?.pin).toBeUndefined();
    });

    it("leaves out an entry whose id or locus is itself invalid", () => {
      const noLocus = "{ id: nolocus, mode: derived }";
      const badId = "{ id: BAD_ID, at: { body: true } }";
      const notMapping = "just-a-string";
      const { c, issues } = parse(
        concept(["type: Guide", ...XS([good, noLocus, badId, notMapping], sources)], body),
      );
      expect(c.facts.map((f) => f.id)).toEqual(["good"]);
      expect(issues.filter((i) => i.startsWith("error "))).toHaveLength(3);
    });

    it("serves facts that cite an invalid source without a recipe", () => {
      const { c, raw } = parse(
        concept(["type: Guide", ...XS([good], ["s: { kind: file }"])], body),
      );
      expect(errorsOf(raw).join("\n")).toContain("x-silica.sources.s.path");
      expect(c.facts.map((f) => f.id)).toEqual(["good"]);
      expect(c.facts[0]?.sourceId).toBe("s");
      expect(c.facts[0]?.source).toBeUndefined();
    });

    it("serves the first of two facts with one id and reports the second", () => {
      const { c, raw } = parse(
        concept(
          ["type: Guide", ...XS([good, "{ id: good, at: { section: Bad } }"], sources)],
          body,
        ),
      );
      expect(errorsOf(raw)).toContain('x-silica.facts[1].id: duplicate fact id "good"');
      expect(c.facts).toHaveLength(1);
      expect(c.facts[0]?.at).toEqual({ section: "Good" });
    });

    it("keeps the facts when the listing in x-silica.store is invalid", () => {
      const { c, issues } = parse(
        concept(["type: Guide", ...XS([good], sources), "  store: { id: x }"], body),
      );
      expect(issues).toContainEqual(expect.stringMatching(/^error x-silica .*x-silica\.store/));
      expect(c.facts.map((f) => f.id)).toEqual(["good"]);
    });
  });

  it("passes on x-silica warnings (unknown keys, unknown source ids)", () => {
    const { issues } = parse(
      concept(
        [
          "type: Service",
          "x-silica: { v: 1, later: true, facts: [{ id: a, at: { body: true }, source: nope, mode: attested, attest: { by: 'human:x', at: '2026-01-01T00:00:00Z', expires: '2027-01-01T00:00:00Z' } }] }",
        ],
        "Prose.",
      ),
    );
    expect(issues).toEqual([
      "warning x-silica services/service-a.md x-silica.later",
      "warning x-silica services/service-a.md x-silica.facts[0].source",
    ]);
  });

  it("warns when a recipe has no OKF source entry with a resource", () => {
    const { c, issues } = parse(
      concept(
        [
          "type: Service",
          "sources:",
          "  - id: readme",
          "    title: README without a resource",
          ...XS(
            [
              "{ id: run, at: { body: true }, source: readme, mode: derived, extract: { kind: whole } }",
            ],
            ["readme: { kind: http, url: 'https://docs.example.com/a' }"],
          ),
        ],
        "Prose.",
      ),
    );
    expect(issues).toEqual([
      "warning okf-source services/service-a.md sources[0].resource",
      "warning fact-source services/service-a.md x-silica.facts[0].source",
    ]);
    expect(c.facts[0]?.sourceRef).toBeUndefined();
    expect(c.facts[0]?.source).toEqual({ kind: "http", url: "https://docs.example.com/a" });
  });

  it("warns about a regex extractor only when the store config forbids it", () => {
    const text = concept(
      [
        "type: Service",
        "sources: [{ id: s, resource: 'https://docs.example.com/a' }]",
        ...XS(
          [
            "{ id: v, at: { body: true }, source: s, mode: derived, extract: { kind: regex, pattern: 'v(\\d+)', group: 1 } }",
          ],
          ["s: { kind: http, url: 'https://docs.example.com/a' }"],
        ),
      ],
      "v1",
    );
    expect(parse(text).issues).toEqual([
      "warning fact-extract services/service-a.md x-silica.facts[0].extract",
    ]);
    const allowed = defaultConfig({ sources: { allowRegexExtractor: true } });
    expect(parse(text, allowed).issues).toEqual([]);
  });

  it.each([
    [
      "generated.at without an offset",
      ["generated: { by: x/1, at: '2026-11-11T12:00:00' }"],
      "generated.at",
    ],
    ["a date-only stale_after", ["stale_after: 2026-11-11"], "stale_after"],
    [
      "a bare verified mapping",
      ["verified: { by: 'human:x', at: '2026-11-11' }"],
      "verified[0].at",
    ],
    ["a verified list entry", ["verified: [{ by: 'human:x', at: 12 }]"], "verified[0].at"],
    [
      "a source last_modified",
      ["sources: [{ id: s, resource: r, last_modified: yesterday }]"],
      "sources[0].last_modified",
    ],
  ])("warns about a timestamp: %s", (_, fm, path) => {
    expect(parse(concept(["type: Service", ...fm], "Prose.")).issues).toEqual([
      `warning okf-timestamp services/service-a.md ${path}`,
    ]);
  });

  it("accepts a bare verified mapping as a one-element list", () => {
    const fm = ["type: Service", "verified: { by: 'human:x', at: '2026-11-11T12:00:00Z' }"];
    expect(parse(concept(fm, "Prose.")).issues).toEqual([]);
  });

  it("tolerates malformed source lists", () => {
    expect(parse(concept(["type: Service", "sources: readme"], "Prose.")).issues).toEqual([
      "warning okf-source services/service-a.md sources",
    ]);
    expect(
      parse(
        concept(
          ["type: Service", "sources: [readme, { id: a, resource: r }, { id: a, resource: s }]"],
          "P.",
        ),
      ).issues,
    ).toEqual([
      "warning okf-source services/service-a.md sources[0]",
      "warning okf-source services/service-a.md sources[2].id",
    ]);
  });
});

describe("pins that cannot work", () => {
  const SHA = "a".repeat(64);
  const sources = ["s: { kind: file, path: a.txt }"];
  const pinFact = (mode: string, pin: string) =>
    `{ id: p, at: { section: Port }, source: s, mode: ${mode}, extract: { kind: whole }, pin: ${pin} }`;
  const doc = (text: string, mode: string, pin: string) =>
    concept(["type: Guide", ...XS([pinFact(mode, pin)], sources)], "# Port", "", text);
  const pinWith = (fact?: string) =>
    `{ sha256: ${SHA}, at: "2026-11-01T00:00:00Z"${fact === undefined ? "" : `, fact: ${fact}`} }`;
  const pinWarnings = (raw: ReturnType<typeof parse>["raw"]) =>
    raw.filter((i) => i.rule === "fact-pin").map((i) => `${i.severity} ${i.path}: ${i.message}`);

  /** The fingerprint the fact will have once it is pinned. */
  function currentFingerprint(text: string, mode: string): string {
    const bare = parse(doc(text, mode, pinWith())).c.facts[0];
    const fp = bare === undefined ? undefined : factFingerprint(bare);
    if (fp === undefined) throw new Error("no fingerprint");
    return fp;
  }

  it.each(["pinned", "derived"])("warns about a %s fact whose pin has no fingerprint", (mode) => {
    const { raw } = parse(doc("Port 8787.", mode, pinWith()));
    expect(pinWarnings(raw)).toEqual([
      expect.stringMatching(
        /^warning x-silica\.facts\[0\]\.pin: the pin of fact 'p' has no fact fingerprint.*re-pin this fact/,
      ),
    ]);
  });

  it("warns when the fingerprint is not the fact's current one", () => {
    const stale = currentFingerprint("Port 8787.", "pinned");
    // The same pin on a fact whose value has since been edited.
    const { raw } = parse(doc("Port 9090.", "pinned", pinWith(JSON.stringify(stale))));
    expect(pinWarnings(raw)).toEqual([
      expect.stringMatching(/^warning x-silica\.facts\[0\]\.pin\.fact: .*different value.*re-pin/),
    ]);
  });

  it("is quiet when the fingerprint is the fact's current one", () => {
    for (const mode of ["pinned", "derived"]) {
      const fp = currentFingerprint("Port 8787.", mode);
      expect(pinWarnings(parse(doc("Port 8787.", mode, pinWith(JSON.stringify(fp)))).raw)).toEqual(
        [],
      );
    }
  });

  it("sees a changed recipe or extractor behind a fingerprint", () => {
    const fp = currentFingerprint("Port 8787.", "pinned");
    const text = concept(
      [
        "type: Guide",
        ...XS([pinFact("pinned", pinWith(JSON.stringify(fp)))], ["s: { kind: file, path: b.txt }"]),
      ],
      "# Port",
      "",
      "Port 8787.",
    );
    expect(pinWarnings(parse(text).raw)).toHaveLength(1);
  });

  it("warns about a pinned fact with nothing to check", () => {
    const fp = currentFingerprint("Works well.", "pinned");
    const { raw } = parse(doc("Works well.", "pinned", pinWith(JSON.stringify(fp))));
    expect(pinWarnings(raw)).toEqual([
      expect.stringMatching(
        /^warning x-silica\.facts\[0\]\.mode: pinned fact 'p' has no checkable term.*stale/,
      ),
    ]);
  });

  it("does not warn about checkable terms, footnote-only differences or derived facts", () => {
    const fp = currentFingerprint("Works on port 8787.[^a]\n\n[^a]: note", "pinned");
    const withNote = doc(
      "Works on port 8787.[^a]\n\n[^a]: note",
      "pinned",
      pinWith(JSON.stringify(fp)),
    );
    expect(pinWarnings(parse(withNote).raw)).toEqual([]);
    // Prose with no terms is fine for a derived fact: it is compared whole.
    const derived = currentFingerprint("Works well.", "derived");
    expect(
      pinWarnings(parse(doc("Works well.", "derived", pinWith(JSON.stringify(derived)))).raw),
    ).toEqual([]);
    // Footnote markers do not count as terms.
    const onlyNote = currentFingerprint("Works well.[^1]\n\n[^1]: 8787", "pinned");
    const { raw } = parse(
      doc("Works well.[^1]\n\n[^1]: 8787", "pinned", pinWith(JSON.stringify(onlyNote))),
    );
    expect(pinWarnings(raw)).toHaveLength(1);
  });

  it("is a warning, never an error, and ignores a fact with no value", () => {
    const { raw } = parse(doc("Port 8787.", "pinned", pinWith()));
    expect(raw.filter((i) => i.rule === "fact-pin").every((i) => i.severity === "warning")).toBe(
      true,
    );
    const missing = concept(
      ["type: Guide", ...XS([pinFact("pinned", pinWith())], sources)],
      "# Other",
      "",
      "Port 8787.",
    );
    expect(pinWarnings(parse(missing).raw)).toEqual([]);
  });
});
