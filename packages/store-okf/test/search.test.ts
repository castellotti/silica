import { MAX_QUERY_TERMS, stem, searchTerms as terms } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { type Concept, parseConcept } from "../src/concept.ts";
import { MAX_SEARCH_LIMIT, SearchIndex } from "../src/search.ts";
import { concept, defaultConfig, newIssues } from "./helpers.ts";

function index(
  ...docs: Array<[id: string, frontmatter: string[], ...body: string[]]>
): SearchIndex {
  const concepts: Concept[] = docs.map(([id, fm, ...body]) =>
    parseConcept(
      id,
      `${id}.md`,
      concept(["type: Note", ...fm], ...body),
      defaultConfig(),
      newIssues(),
    ),
  );
  return new SearchIndex(concepts);
}

describe("terms", () => {
  it("lowercases, splits on non-word characters, drops stop words and single letters", () => {
    expect(terms("How do I run service-a on Port 8787?")).toEqual([
      "run",
      "servic",
      "port",
      "8787",
    ]);
    expect(terms("v2 x 7")).toEqual(["v2", "7"]);
  });

  it("folds compatibility forms", () => {
    expect(terms("ｓｅｒｖｉｃｅ")).toEqual(terms("service"));
  });

  it.each([
    ["policies", "policy"],
    ["boxes", "box"],
    ["addresses", "address"],
    ["ports", "port"],
    ["status", "status"],
    ["class", "class"],
    ["analysis", "analysis"],
    ["running", "run"],
    ["stopped", "stop"],
    ["falling", "fall"],
    ["building", "build"],
    ["configured", "configur"],
    ["configure", "configur"],
    ["services", "servic"],
    ["string", "string"],
    ["thing", "thing"],
    ["v2", "v2"],
  ])("stems %s → %s", (word, expected) => {
    expect(stem(word)).toBe(expected);
  });

  it.each([
    ["make", "makes", "making"],
    ["rate", "rates", "rated"],
    ["base", "based", "basing"],
    ["use", "used", "using"],
    ["deploy", "deployed", "deploying"],
  ])("gives %s and its forms one stem", (...words) => {
    expect(new Set(words.map(stem)).size).toBe(1);
  });
});

describe("ranking", () => {
  it("weights the title above the body", () => {
    const idx = index(
      ["mentions", ["title: Notes"], "Some words about deployment and other things."],
      ["titled", ["title: Deployment"], "Some words about other things entirely."],
    );
    expect(idx.search("deployment", 5).map((h) => h.key)).toEqual(["titled#body", "mentions#body"]);
  });

  it("scores a fact with no verification mode at half", () => {
    const sourced = [
      "x-silica:",
      "  v: 1",
      "  sources: { s: { kind: file, path: a.txt } }",
      "  facts:",
      "    - { id: f, at: { body: true }, source: s, mode: derived, extract: { kind: whole } }",
    ];
    const body = "Deployment notes about the release train.";
    const plain = index(["a", ["title: A"], body]).search("deployment release", 1)[0];
    const checked = index(["a", ["title: A", ...sourced], body]).search("deployment release", 1)[0];
    expect(plain?.score).toBeGreaterThan(0);
    expect(plain?.score).toBeCloseTo((checked?.score ?? 0) / 2, 12);
  });

  it("ranks a fact with a mode above an otherwise identical one without", () => {
    const sourced = [
      "x-silica:",
      "  v: 1",
      "  sources: { s: { kind: file, path: a.txt } }",
      "  facts:",
      "    - { id: f, at: { body: true }, source: s, mode: derived, extract: { kind: whole } }",
    ];
    const idx = index(
      ["a-plain", ["title: Glossary"], "Deployment means releasing."],
      ["b-checked", ["title: Glossary", ...sourced], "Deployment means releasing."],
    );
    expect(idx.search("deployment", 5).map((h) => h.key)).toEqual(["b-checked#f", "a-plain#body"]);
  });

  it("does not halve the score of a placeholder, so it can be reported as a known gap", () => {
    const facts = () => [
      "x-silica:",
      "  v: 1",
      "  sources: { s: { kind: file, path: a.txt } }",
      "  facts:",
      "    - { id: a, at: { section: Recalls }, source: s, mode: derived, extract: { kind: whole } }",
      "    - { id: b, at: { section: Recalls } }",
    ];
    const body = ["# Recalls", "", "Brake recall."];
    const filled = index(["c", ["title: Car", ...facts()], ...body]);
    const hole = index(["c", ["title: Car", ...facts()], "# Recalls", "", "_Not found._"]);
    const full = filled.search("car recalls", 5);
    // With a value and no mode, fact b scores half of fact a (same locus, same title)...
    expect(full[1]?.score).toBeCloseTo((full[0]?.score ?? 0) / 2, 12);
    // ...as a placeholder it keeps its full score: it is a gap to report, not an unverifiable answer.
    const placeholder = hole.search("car recalls", 5).find((h) => h.key === "c#b");
    const sourced = hole.search("car recalls", 5).find((h) => h.key === "c#a");
    expect(placeholder?.score).toBeGreaterThan((sourced?.score ?? 0) * 0.9);
  });

  it("weights a section heading above the section text", () => {
    const idx = index([
      "service",
      [
        "x-silica:",
        "  v: 1",
        "  facts:",
        "    - { id: a, at: { section: Overview } }",
        "    - { id: b, at: { section: Ports } }",
      ],
      "# Overview",
      "",
      "Listens on two ports.",
      "",
      "# Ports",
      "",
      "8787 and 8788.",
    ]);
    expect(idx.search("ports", 5).map((h) => h.key)).toEqual(["service#b", "service#a"]);
  });

  it("prefers rare terms over common ones", () => {
    const idx = index(
      ["a", [], "service service service rollback"],
      ["b", [], "service"],
      ["c", [], "service"],
    );
    expect(idx.search("service rollback", 1).map((h) => h.key)).toEqual(["a#body"]);
  });

  it("weights a rare term above repeats of a common one", () => {
    const idx = index(
      ["x", [], "common common common"],
      ["y", [], "rare"],
      ["z1", [], "common"],
      ["z2", [], "common"],
      ["z3", [], "common"],
    );
    expect(idx.search("common rare", 1).map((h) => h.key)).toEqual(["y#body"]);
  });

  it("indexes frontmatter field names as headings", () => {
    const idx = index([
      "svc",
      ["port: 8787", "x-silica: { v: 1, facts: [{ id: p, at: { field: port } }] }"],
      "Body.",
    ]);
    expect(idx.search("port", 5).map((h) => h.key)).toEqual(["svc#p"]);
  });

  it("ignores footnotes in fact values", () => {
    const idx = index(["a", [], "Body text.[^manual]", "", "[^manual]: Operations manual"]);
    expect(idx.search("manual", 5)).toEqual([]);
    expect(idx.search("body", 5).map((h) => h.key)).toEqual(["a#body"]);
  });

  it("matches only whole alias phrases for expansion", () => {
    const idx = index(
      ["target", ["title: Payments Gateway", "aliases: [blue box]"], "Handles card payments."],
      ["other", ["title: Gateway notes"], "The payments gateway restarts nightly."],
    );
    expect(idx.search("blue box", 5).map((h) => h.key)).toEqual(["target#body", "other#body"]);
    expect(idx.search("blue", 5).map((h) => h.key)).toEqual(["target#body"]);
  });
});

describe("within", () => {
  // Two folders holding the same words; `b/` ranks first on them.
  const idx = index(
    ["a/one", ["title: Watering"], "Water tomato plants deeply."],
    ["a/two", ["title: Mulch"], "Mulch tomato beds with straw."],
    ["b/one", ["title: Tomato watering tomato"], "Water tomato plants daily, tomato."],
    ["b/one/deep", ["title: Tomato tomato"], "Tomato tomato tomato water."],
    ["ab/one", ["title: Tomato"], "Water tomato."],
  );

  it("returns only the facts of concepts within the prefixes", () => {
    expect(idx.search("water tomato", 10, { within: ["a"] }).map((h) => h.key)).toEqual([
      "a/one#body",
      "a/two#body",
    ]);
    expect(
      idx
        .search("water tomato", 10, { within: ["b/"] })
        .map((h) => h.key)
        .sort(),
    ).toEqual(["b/one#body", "b/one/deep#body"]);
    expect(
      idx
        .search("water tomato", 10, { within: ["a/two", "ab"] })
        .map((h) => h.key)
        .sort(),
    ).toEqual(["a/two#body", "ab/one#body"]);
  });

  it("scores a fact the same with and without the filter", () => {
    const whole = new Map(idx.search("water tomato", 10).map((h) => [h.key, h.score]));
    const scoped = idx.search("water tomato", 10, { within: ["a"] });
    expect(scoped.length).toBeGreaterThan(0);
    for (const hit of scoped) expect(hit.score).toBe(whole.get(hit.key));
  });

  it("fills the slots from inside the scope when facts outside it rank first", () => {
    expect(idx.search("tomato", 1).map((h) => h.key)).not.toEqual(["a/one#body"]);
    expect(idx.search("tomato", 1, { within: ["a/"] }).map((h) => h.key)).toHaveLength(1);
    expect(idx.search("tomato", 1, { within: ["a/"] })[0]?.key).toMatch(/^a\//);
  });

  it("searches everything with an empty list", () => {
    expect(idx.search("tomato", 10, { within: [] })).toEqual(idx.search("tomato", 10));
  });
});

describe("limits", () => {
  const big = index(
    // Indexed in reverse key order, so only the tie-break puts the hits in key order.
    ...Array.from({ length: 150 }, (_, i): [string, string[], string] => [
      `c${String(149 - i).padStart(3, "0")}`,
      [],
      "shared",
    ]),
  );

  it("caps the number of hits", () => {
    expect(big.search("shared", 1000)).toHaveLength(MAX_SEARCH_LIMIT);
    expect(big.search("shared", 2.9)).toHaveLength(2);
  });

  it("breaks ties by key", () => {
    expect(big.search("shared", 3).map((h) => h.key)).toEqual([
      "c000#body",
      "c001#body",
      "c002#body",
    ]);
  });

  it("considers only the first query terms", () => {
    const idx = index(["a", [], "needle"]);
    const filler = Array.from({ length: MAX_QUERY_TERMS }, (_, i) => `filler${i}`).join(" ");
    expect(idx.search(`needle ${filler}`, 5)).toHaveLength(1);
    expect(idx.search(`${filler} needle`, 5)).toEqual([]);
  });

  it("handles an empty index", () => {
    expect(new SearchIndex([]).search("anything", 5)).toEqual([]);
    expect(new SearchIndex([]).size).toBe(0);
  });
});
