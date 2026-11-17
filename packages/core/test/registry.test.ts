import {
  type ListedCandidate,
  type LookupFact,
  type LookupGap,
  type LookupResult,
  matchListed,
  mergeLookups,
  oneLine,
  resolveScope,
  validateProjectFile,
  validateRegistry,
  validateXSilica,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { expectError } from "./helpers.ts";

describe("resolveScope", () => {
  const stores = ["service-a", "service-b"];

  it("prefers the explicit argument over everything else", () => {
    expect(
      resolveScope({ argument: "x", env: "e", project: ["p"], active: "r", stores: ["x"] }),
    ).toEqual({ ids: ["x"], source: "argument" });
  });

  it("uses SILICA_STORE before the project file", () => {
    expect(resolveScope({ env: "e", project: ["p"], active: "r", stores })).toEqual({
      ids: ["e"],
      source: "SILICA_STORE",
    });
  });

  it("uses the project file before the registry's active store", () => {
    expect(resolveScope({ project: ["p", "q"], active: "r", stores })).toEqual({
      ids: ["p", "q"],
      source: "project",
    });
  });

  it("uses the active store before the only store", () => {
    expect(resolveScope({ active: "service-b", stores: ["service-b"] })).toEqual({
      ids: ["service-b"],
      source: "registry",
    });
  });

  it("falls back to the only configured store", () => {
    expect(resolveScope({ stores: ["service-a"] })).toEqual({
      ids: ["service-a"],
      source: "only-store",
    });
  });

  it("returns nothing when several stores are configured and no default is set", () => {
    expect(resolveScope({ stores })).toBeUndefined();
    expect(resolveScope({ stores: [] })).toBeUndefined();
  });

  it("treats empty values as absent", () => {
    expect(
      resolveScope({ argument: "", env: "", project: [], active: "", stores }),
    ).toBeUndefined();
  });
});

describe("matchListed", () => {
  const listed = (id: string, title: string, tags: string[], description?: string) =>
    ({
      id,
      title,
      tags,
      access: "none",
      audience: "public",
      remote: `https://example.com/${id}.git`,
      ...(description ? { description } : {}),
    }) satisfies ListedCandidate;
  const candidates = [
    listed("team-x-handbook", "Team X handbook", ["handbook", "onboarding"]),
    listed("service-a-ops", "Service A operations", ["runbook"], "Ports and limits of service A"),
  ];

  it("names a store whose title, description or tags match the query", () => {
    expect(matchListed("service a ports", candidates).map((h) => h.id)).toEqual(["service-a-ops"]);
    expect(matchListed("onboarding handbook", candidates).map((h) => h.id)).toEqual([
      "team-x-handbook",
    ]);
  });

  it("needs at least half of the query's terms", () => {
    expect(matchListed("handbook pizza lunch menu", candidates)).toEqual([]);
    expect(matchListed("handbook pizza", candidates).map((h) => h.id)).toEqual(["team-x-handbook"]);
  });

  it("returns nothing for a query of stop words, and never leaks the tags", () => {
    expect(matchListed("what is the", candidates)).toEqual([]);
    const [hit] = matchListed("handbook", candidates);
    expect(hit).not.toHaveProperty("tags");
  });

  it("orders by matched terms, then id, and honours the limit", () => {
    const many = [
      listed("b-store", "Widget notes", []),
      listed("a-store", "Widget notes", []),
      listed("c-store", "Widget gadget notes", []),
    ];
    expect(matchListed("widget gadget", many).map((h) => h.id)).toEqual([
      "c-store",
      "a-store",
      "b-store",
    ]);
    expect(matchListed("widget gadget", many, 2)).toHaveLength(2);
  });
});

describe("mergeLookups", () => {
  const caps = { llm: false, write: "disabled" };
  const fact = (key: string): LookupFact => ({
    key: key as LookupFact["key"],
    title: key,
    value: "v",
    verdict: {
      level: "re-derived",
      verified: true,
      detail: "checked",
      checkedAt: "2026-11-13T00:00:00Z",
      cached: false,
    },
  });
  const result = (store: string, keys: string[], extra: Partial<LookupResult> = {}) =>
    ({
      store,
      storeRevision: `rev-${store}`,
      facts: keys.map(fact),
      gaps: [],
      coverage: keys.length > 0 ? "covered" : "not-covered",
      summary: `section of ${store}\n`,
      capabilities: caps,
      ...extra,
    }) satisfies LookupResult;

  it("interleaves hits by rank and labels each with its store", () => {
    const merged = mergeLookups(
      [result("service-b", ["b#1", "b#2"]), result("service-a", ["a#1", "a#2", "a#3"])],
      [],
      caps,
    );
    expect(merged.facts.map((f) => `${f.store}:${f.key}`)).toEqual([
      "service-a:a#1",
      "service-b:b#1",
      "service-a:a#2",
      "service-b:b#2",
      "service-a:a#3",
    ]);
    expect(merged.stores.map((s) => s.id)).toEqual(["service-a", "service-b"]);
  });

  it("shows only stores that answered, each in its own section", () => {
    const merged = mergeLookups([result("service-a", []), result("service-b", ["b#1"])], [], caps);
    expect(merged.summary).toContain("section of service-b");
    expect(merged.summary).not.toContain("section of service-a");
    expect(merged.summary).toContain("searched 2 stores (service-a, service-b): 1 fact");
  });

  describe("known gaps", () => {
    const gap = (key: string): LookupGap => ({
      key: key as LookupGap["key"],
      title: key,
      state: "placeholder",
      verdict: {
        level: "unverified",
        verified: false,
        problem: "not-covered",
        detail: "placeholder",
        checkedAt: "2026-11-13T00:00:00Z",
        cached: false,
      },
    });

    it("collects the gaps of every store, labelled, in store order", () => {
      const merged = mergeLookups(
        [
          result("service-b", ["b#1"], { gaps: [gap("b#g")] }),
          result("service-a", [], { gaps: [gap("a#g1"), gap("a#g2")] }),
        ],
        [],
        caps,
      );
      expect(merged.gaps.map((g) => `${g.store}:${g.key}`)).toEqual([
        "service-a:a#g1",
        "service-a:a#g2",
        "service-b:b#g",
      ]);
      expect(merged.summary).toContain("1 fact, 3 known gaps, coverage");
    });

    it("keeps a store that has only gaps: its section, its result, no 'no facts' line", () => {
      const merged = mergeLookups(
        [
          result("service-a", [], {
            gaps: [gap("a#g")],
            research: {
              needed: true,
              gapId: "g1",
              directive: "Look.",
              submitTool: "silica_submit",
            },
          }),
        ],
        [],
        caps,
      );
      expect(merged.summary).toContain("section of service-a");
      expect(merged.summary).not.toContain("No facts in these stores");
      expect(merged.results.map((r) => r.store)).toEqual(["service-a"]);
      expect(merged.coverage).toBe("not-covered");
    });

    it("names listed stores only when no store had a fact or a gap", () => {
      const hint = {
        id: "other",
        title: "Other",
        access: "none",
        audience: "public" as const,
        remote: "https://example.com/other.git",
      };
      const withGap = mergeLookups([result("service-a", [], { gaps: [gap("a#g")] })], [hint], caps);
      expect(withGap.listed).toBeUndefined();
      expect(mergeLookups([result("service-a", [])], [hint], caps).listed).toEqual([hint]);
    });
  });

  it("combines coverage over the stores that had facts", () => {
    const partial = result("service-b", ["b#1"], { coverage: "partial" });
    expect(mergeLookups([result("service-a", ["a#1"]), partial], [], caps).coverage).toBe(
      "partial",
    );
    expect(mergeLookups([result("service-a", ["a#1"])], [], caps).coverage).toBe("covered");
    expect(
      mergeLookups([result("service-a", []), result("service-b", [])], [], caps).coverage,
    ).toBe("not-covered");
  });

  it("with no hits anywhere: one research directive and the listed stores", () => {
    const research = (gapId: string) => ({
      needed: true as const,
      gapId,
      directive: "Look it up.",
      submitTool: "silica_submit" as const,
    });
    const hint = {
      id: "team-x-handbook",
      title: "Team X handbook",
      access: "a team-x account",
      audience: "restricted" as const,
      remote: "https://example.com/team-x.git",
    };
    const merged = mergeLookups(
      [
        result("service-b", [], { research: research("gap-b") }),
        result("service-a", [], { research: research("gap-a") }),
      ],
      [hint],
      caps,
    );
    expect(merged.summary.match(/Research needed/g)).toHaveLength(1);
    expect(merged.summary).toContain("Research needed (gap-a)");
    expect(merged.summary).toContain("team-x-handbook: Team X handbook (restricted)");
    expect(merged.summary).toContain("access: a team-x account");
    expect(merged.listed).toEqual([hint]);
  });

  it("lists the stores that could not be searched, on one line each and in the report", () => {
    const merged = mergeLookups([result("service-a", ["a#1"])], [], caps, [
      { id: "service-b", error: "disk\non fire\u001b[2J" },
    ]);
    expect(merged.skipped).toEqual([{ id: "service-b", error: "disk\non fire\u001b[2J" }]);
    expect(merged.summary).toContain("Not searched: service-b (disk on fire [2J)");
    expect(merged.summary).not.toContain("\u001b");
    expect(mergeLookups([result("service-a", ["a#1"])], [], caps).skipped).toBeUndefined();
  });

  it("keeps the full result only of stores that had facts or need research", () => {
    const research = {
      needed: true as const,
      gapId: "gap-b",
      directive: "Look it up.",
      submitTool: "silica_submit" as const,
    };
    const merged = mergeLookups(
      [
        result("service-a", ["a#1"]),
        result("service-b", [], { research }),
        result("service-c", []),
      ],
      [],
      caps,
    );
    expect(merged.results.map((r) => r.store)).toEqual(["service-a", "service-b"]);
    expect(merged.stores.map((s) => s.id)).toEqual(["service-a", "service-b", "service-c"]);
  });

  it("names listed stores only when nothing was found", () => {
    const hint = {
      id: "team-x-handbook",
      title: "Team X handbook",
      access: "none",
      audience: "public" as const,
      remote: "https://example.com/team-x.git",
    };
    const merged = mergeLookups([result("service-a", ["a#1"])], [hint], caps);
    expect(merged.listed).toBeUndefined();
    expect(merged.summary).not.toContain("team-x-handbook");
  });
});

describe("registry file", () => {
  it("accepts an empty file and a full one", () => {
    expect(validateRegistry(null)).toMatchObject({
      ok: true,
      value: { stores: [], directories: [] },
    });
    const full = validateRegistry({
      active: "service-a",
      stores: [{ id: "service-a", remote: "https://example.com/a.git", branch: "main" }],
      directories: [{ remote: "https://example.com/dir.git", autoClone: true }],
    });
    expect(full).toMatchObject({
      ok: true,
      value: {
        active: "service-a",
        stores: [{ id: "service-a", remote: "https://example.com/a.git", branch: "main" }],
        directories: [{ remote: "https://example.com/dir.git", autoClone: true }],
      },
    });
  });

  it("rejects unknown keys, so a typo cannot fall back silently", () => {
    expectError(validateRegistry({ activ: "service-a" }), "activ", "unknown key");
    expectError(
      validateRegistry({ stores: [{ id: "a", path: "/x", tokn: "secret" }] }),
      "stores[0].tokn",
      "unknown key",
    );
  });

  it("rejects an active store that is not registered", () => {
    expectError(
      validateRegistry({ active: "service-b", stores: [{ id: "service-a", path: "/a" }] }),
      "active",
      "not in stores",
    );
    expectError(validateRegistry({ active: "service-a" }), "active", "not in stores");
  });

  it("rejects duplicate store ids and a directory listed twice", () => {
    expect(
      validateRegistry({
        stores: [
          { id: "service-a", path: "/a" },
          { id: "service-a", path: "/b" },
        ],
      }).ok,
    ).toBe(false);
    expectError(
      validateRegistry({
        directories: [
          { remote: "https://example.com/dir.git" },
          { remote: "https://example.com/dir.git" },
        ],
      }),
      "directories[1]",
      "listed twice",
    );
  });

  it("allows the same directory remote on two branches", () => {
    expect(
      validateRegistry({
        directories: [
          { remote: "https://example.com/dir.git", branch: "main" },
          { remote: "https://example.com/dir.git", branch: "next" },
        ],
      }).ok,
    ).toBe(true);
  });

  it("rejects a bad store id and credentials in a remote", () => {
    expectError(
      validateRegistry({ stores: [{ id: "Service A", path: "/a" }] }),
      "stores[0].id",
      "",
    );
    expectError(
      validateRegistry({ stores: [{ id: "a", remote: "https://user:pw@example.com/a.git" }] }),
      "stores[0].remote",
      "credentials",
    );
  });
});

describe("project file", () => {
  it("takes one store or a list", () => {
    expect(validateProjectFile({ store: "service-a" })).toMatchObject({
      ok: true,
      value: { stores: ["service-a"] },
    });
    expect(validateProjectFile({ stores: ["service-a", "service-b"] })).toMatchObject({
      ok: true,
      value: { stores: ["service-a", "service-b"] },
    });
  });

  it("rejects both keys, none, an empty list, duplicates and unknown keys", () => {
    expectError(validateProjectFile({ store: "a", stores: ["b"] }), "", "not both");
    expectError(validateProjectFile({}), "", "at least one store");
    expectError(validateProjectFile({ stores: [] }), "", "at least one store");
    expectError(validateProjectFile({ stores: ["a", "a"] }), "stores", "twice");
    expectError(validateProjectFile({ store: "a", branch: "main" }), "branch", "unknown key");
  });

  it("holds ids only: a path or credential-looking value is not a store id", () => {
    expect(validateProjectFile({ store: "../elsewhere" }).ok).toBe(false);
    expect(validateProjectFile({ store: "https://example.com/a.git" }).ok).toBe(false);
  });
});

describe("x-silica.store (directory entries)", () => {
  const listing = {
    id: "service-a",
    remote: "https://example.com/service-a.git",
    audience: "public",
    access: "none",
  };

  it("reads a listing and defaults the format to okf", () => {
    const result = validateXSilica({ v: 1, store: { ...listing, branch: "main" } });
    expect(result).toMatchObject({
      ok: true,
      value: { store: { ...listing, branch: "main", format: "okf" } },
    });
  });

  it("requires id, remote, audience and access", () => {
    for (const key of ["id", "remote", "audience", "access"]) {
      const { [key]: _omitted, ...rest } = listing as Record<string, string>;
      expectError(validateXSilica({ v: 1, store: rest }), `x-silica.store.${key}`, "is required");
    }
  });

  it("limits the access text and takes only a valid branch", () => {
    expect(validateXSilica({ v: 1, store: { ...listing, access: "x".repeat(200) } }).ok).toBe(true);
    expectError(
      validateXSilica({ v: 1, store: { ...listing, access: "x".repeat(201) } }),
      "x-silica.store.access",
      "",
    );
    for (const branch of ["-x", "a..b", "a b", "a:b"]) {
      expectError(
        validateXSilica({ v: 1, store: { ...listing, branch } }),
        "x-silica.store.branch",
        "",
      );
    }
  });

  it("rejects an unknown key, a bad audience, credentials and control characters", () => {
    expectError(
      validateXSilica({ v: 1, store: { ...listing, token: "x" } }),
      "x-silica.store.token",
      "unknown key",
    );
    expectError(
      validateXSilica({ v: 1, store: { ...listing, audience: "everyone" } }),
      "x-silica.store.audience",
      "",
    );
    expectError(
      validateXSilica({ v: 1, store: { ...listing, remote: "https://user:pw@example.com/a.git" } }),
      "x-silica.store.remote",
      "credentials",
    );
    expectError(
      validateXSilica({ v: 1, store: { ...listing, access: "none\u001b[2J" } }),
      "x-silica.store.access",
      "control characters",
    );
    expectError(
      validateXSilica({ v: 1, store: { ...listing, id: "Not An Id" } }),
      "x-silica.store.id",
      "",
    );
  });
});

describe("oneLine", () => {
  it("folds whitespace and drops control characters such as escape sequences", () => {
    expect(oneLine("a\n  b\t c ")).toBe("a b c");
    expect(oneLine("title\u001b[31m red\u0007\u0000 end")).toBe("title [31m red end");
    expect(oneLine("x\u009b2J")).toBe("x 2J");
  });
});
