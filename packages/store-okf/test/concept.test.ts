import { describe, expect, it } from "vitest";
import { BODY_FACT_ID, parseConcept } from "../src/concept.ts";
import { brief, concept, defaultConfig, md, newIssues } from "./helpers.ts";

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

  it("reports an invalid x-silica block and serves the body instead of its facts", () => {
    const { c, issues } = parse(
      concept(
        [
          "type: Service",
          ...XS(["{ id: a, at: { body: true } }", "{ id: a, at: { body: true } }"]),
        ],
        "Prose.",
      ),
    );
    expect(issues).toContainEqual(expect.stringMatching(/^error x-silica services\/service-a.md/));
    expect(c.facts.map((f) => f.id)).toEqual([BODY_FACT_ID]);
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
