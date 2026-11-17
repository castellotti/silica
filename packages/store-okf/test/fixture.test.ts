// The shared fixture store parses, and its facts come out as written.

import { type Fact, factFingerprint } from "@castellotti/core";
import { beforeAll, describe, expect, it } from "vitest";
import { OkfStore } from "../src/store.ts";
import { brief, FIXTURE_STORE } from "./helpers.ts";

let store: OkfStore;
let facts: Map<string, Fact>;

beforeAll(async () => {
  store = new OkfStore({ id: "fixture", root: FIXTURE_STORE });
  facts = new Map();
  for await (const f of store.listFacts()) facts.set(f.key, f);
});

describe("fixture store", () => {
  it("passes the conformance check with only the tolerated warnings", async () => {
    const check = await store.check();
    expect(check.errors).toEqual([]);
    // Tolerant consumption: log.md frontmatter and a source entry without a resource.
    expect(brief(check.warnings)).toEqual([
      "warning okf-source guides/onboarding.md sources[0].resource",
      "warning okf-log log.md",
    ]);
  });

  it("serves every fact, in key order", () => {
    expect([...facts.keys()]).toEqual([
      "glossary/deployments#body",
      "guides/onboarding#body",
      "services/service-a#build-command",
      "services/service-a#port",
      "services/service-a#run-locally",
      "services/service-b#owner",
      "services/service-b#rate-limit",
      "services/service-b#retention",
    ]);
  });

  it("resolves each locus kind", () => {
    expect(facts.get("services/service-a#run-locally")?.value).toContain(
      "npm install && npm start",
    );
    expect(facts.get("services/service-a#port")?.value).toBe("8787");
    expect(facts.get("services/service-a#build-command")?.value).toBe("npm run build");
    expect(facts.get("glossary/deployments#body")?.value).toContain(
      "one running copy of a service",
    );
  });

  it("covers each mode, the placeholder state and a concept without x-silica", () => {
    const modes = Object.fromEntries([...facts].map(([k, f]) => [k, f.mode ?? "-"]));
    expect(modes).toMatchObject({
      "services/service-a#run-locally": "derived",
      "services/service-b#rate-limit": "pinned",
      "services/service-b#retention": "attested",
      "services/service-b#owner": "-",
      "guides/onboarding#body": "-",
    });
    expect(facts.get("services/service-b#owner")?.state).toBe("placeholder");
    expect(facts.get("guides/onboarding#body")?.source).toBeUndefined();
  });

  it("joins recipes and provenance", () => {
    const run = facts.get("services/service-a#run-locally");
    expect(run?.source).toEqual({ kind: "file", path: "snapshots/service-a/README.markdown" });
    expect(run?.sourceRef).toEqual({
      id: "readme",
      resource: "snapshots/service-a/README.markdown",
      title: "service-a README",
    });
  });

  it("carries a pin whose fact fingerprint matches the fact as written", () => {
    const pinned = facts.get("services/service-b#rate-limit") as Fact;
    expect(pinned.pin?.fact).toBe(factFingerprint(pinned));
  });

  it("reads the store config", async () => {
    const config = await store.config();
    expect(config.sources.allow).toContainEqual({ kind: "file", path: "snapshots" });
    expect(config.write.mode).toBe("disabled");
  });

  it("filters by concept and looks up single facts", async () => {
    const keys: string[] = [];
    for await (const f of store.listFacts({ concept: "services/service-b" })) keys.push(f.key);
    expect(keys).toEqual([
      "services/service-b#owner",
      "services/service-b#rate-limit",
      "services/service-b#retention",
    ]);
    expect((await store.getFact("services/service-a#port"))?.value).toBe("8787");
    expect(await store.getFact("services/service-a#missing")).toBeUndefined();
    expect(await store.getFact("services/service#port")).toBeUndefined();
  });
});

describe("search over the fixture store", () => {
  const top = async (query: string, n = 1) => (await store.search(query, n)).map((h) => h.key);

  it.each([
    ["how do I run service-a locally", "services/service-a#run-locally"],
    ["svc-a port", "services/service-a#port"],
    ["alpha service build", "services/service-a#build-command"],
    ["rollout", "glossary/deployments#body"],
    ["release environment", "glossary/deployments#body"],
    ["building", "services/service-a#build-command"],
    ["request limits", "services/service-b#rate-limit"],
    ["how long are logs kept", "services/service-b#retention"],
    ["deployment", "glossary/deployments#body"],
    ["owner of service-b", "services/service-b#owner"],
    ["Node.js tooling", "guides/onboarding#body"],
  ])("%s → %s", async (query, key) => {
    expect(await top(query)).toEqual([key]);
  });

  it("expands an alias to the concept's title, reaching facts that mention it", async () => {
    // "svc" appears only in service-a's aliases; the onboarding guide mentions "service-a".
    const keys = await top("svc", 10);
    expect(keys.slice(0, 3).every((k) => k.startsWith("services/service-a#"))).toBe(true);
    expect(keys).toContain("guides/onboarding#body");
  });

  it("returns nothing for stop words, unknown words or a non-positive limit", async () => {
    expect(await store.search("the and of what", 5)).toEqual([]);
    expect(await store.search("kubernetes", 5)).toEqual([]);
    expect(await store.search("service", 0)).toEqual([]);
    expect(await store.search("service", -1)).toEqual([]);
    expect(await store.search("service", Number.NaN)).toEqual([]);
  });

  it("is deterministic and limited", async () => {
    const a = await store.search("service", 3);
    const b = await store.search("service", 3);
    expect(a).toEqual(b);
    expect(a).toHaveLength(3);
    for (let i = 1; i < a.length; i++) {
      const [prev, cur] = [a[i - 1], a[i]] as [(typeof a)[0], (typeof a)[0]];
      expect(prev.score > cur.score || (prev.score === cur.score && prev.key < cur.key)).toBe(true);
    }
  });
});
