// Adversarial probes for the verifier (C.12): each mutates a source or a fact the way real drift
// does, and the verdict must stop being a pass. Known misses of the term check are recorded with
// their expected (wrong) outcome so the limitation stays visible.
import {
  contentHash,
  type Extract,
  extract,
  type Fact,
  type FactMode,
  factFingerprint,
  normalise,
  type Verdict,
  verifyFact,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { FakeFetcher, md, TestClock } from "../helpers.ts";

const SOURCE = md(
  "# service-a",
  "",
  "## Running locally",
  "",
  "Requires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.",
  "",
  "```sh",
  "npm install",
  "```",
  "",
  "```sh",
  "PORT=8787 npm start",
  "```",
  "",
  "## Deploy",
  "",
  "Push to main; the pipeline deploys to deploy.example.com.",
);

const SECTION: Extract = { kind: "md-section", heading: "Running locally" };
const SECOND_BLOCK: Extract = { kind: "md-codeblock", heading: "Running locally", index: 1 };
const DEPLOY: Extract = { kind: "md-section", heading: "Deploy" };

function regionOf(spec: Extract, text = SOURCE): string {
  const r = extract(spec, text, { allowRegex: false });
  if (!r.ok) throw new Error(r.message);
  return normalise(r.value);
}

/**
 * Verifies a fact pinned against SOURCE at rev-1, after the source changed to `live` (served at
 * `rev`, rev-2 by default). `pinnedValue` is the value when it was pinned (default: `value`).
 */
async function check(
  mode: FactMode,
  spec: Extract,
  value: string,
  live: string,
  over: Partial<Fact> = {},
  opts: { pinnedValue?: string; rev?: string } = {},
): Promise<Verdict> {
  const clock = new TestClock();
  const fetcher = new FakeFetcher("git", live);
  if (opts.rev) fetcher.rev = opts.rev;
  const fact: Fact = {
    key: "services/service-a#probe",
    concept: "services/service-a",
    id: "probe",
    title: "service-a",
    at: { section: "Run Locally" },
    state: "present",
    value,
    sourceId: "readme",
    source: { kind: "git", repo: "https://github.com/example-org/service-a", path: "README.md" },
    mode,
    extract: spec,
    pin: { sha256: contentHash(regionOf(spec)), rev: "rev-1", at: "2026-11-01T00:00:00Z" },
    ...over,
  };
  if (fact.pin) {
    const pinnedForm = { ...fact, value: opts.pinnedValue ?? value, extract: spec };
    fact.pin = { ...fact.pin, fact: factFingerprint(pinnedForm) as string };
  }
  return verifyFact(
    fact,
    {
      store: "main",
      storeRevision: "store-1",
      sources: {
        allow: [{ kind: "git", host: "github.com", repo: "example-org/*" }],
        maxAge: { file: 0, git: 0, http: 0 },
        allowRegexExtractor: false,
      },
      fetchers: { git: fetcher },
      clock,
    },
    { expiresAt: clock.ms + 60_000 },
  );
}

const PARAPHRASE = "Run it with Node.js 22.19.0; it listens on port 8787.";

describe("the unmutated source still passes (control)", () => {
  it("derived section", async () => {
    expect(await check("derived", SECTION, regionOf(SECTION), SOURCE)).toMatchObject({
      level: "re-derived",
      verified: true,
    });
  });

  it("pinned paraphrase", async () => {
    expect(await check("pinned", SECTION, PARAPHRASE, SOURCE)).toMatchObject({
      level: "unchanged",
      verified: true,
    });
  });
});

describe("probes that must change the verdict", () => {
  it("changed number (derived): drifted", async () => {
    const live = SOURCE.replace("port 8787", "port 9090");
    const v = await check("derived", SECTION, regionOf(SECTION), live);
    expect(v).toMatchObject({ verified: false, problem: "drifted" });
    expect(v.liveValue).toContain("9090");
  });

  it("changed number (pinned): stale with the missing term", async () => {
    const live = SOURCE.replaceAll("8787", "9090");
    expect(await check("pinned", SECTION, PARAPHRASE, live)).toMatchObject({
      level: "unverified",
      problem: "stale",
      missingTerms: ["8787"],
    });
  });

  it("removed section: extract-failed", async () => {
    const live = SOURCE.replace(/## Deploy[\s\S]*$/, "");
    expect(await check("derived", DEPLOY, regionOf(DEPLOY), live)).toMatchObject({
      verified: false,
      problem: "extract-failed",
    });
  });

  it("swapped code blocks: drifted", async () => {
    const live = SOURCE.replace("npm install", "@@")
      .replace("PORT=8787 npm start", "npm install")
      .replace("@@", "PORT=8787 npm start");
    expect(await check("derived", SECOND_BLOCK, regionOf(SECOND_BLOCK), live)).toMatchObject({
      verified: false,
      problem: "drifted",
      liveValue: "npm install",
    });
  });

  it("text moved out of the section (derived): drifted", async () => {
    const sentence = "Requires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.";
    const live = SOURCE.replace(`${sentence}\n\n`, "").replace(
      "Push to main;",
      `${sentence}\n\nPush to main;`,
    );
    expect(await check("derived", SECTION, regionOf(SECTION), live)).toMatchObject({
      verified: false,
      problem: "drifted",
    });
  });

  it("text moved out of the section (pinned): stale", async () => {
    const sentence = "Requires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.";
    const live = SOURCE.replace(sentence, "See the deploy notes.").replace(
      "Push to main;",
      `${sentence} Push to main;`,
    );
    expect(await check("pinned", SECTION, PARAPHRASE, live)).toMatchObject({
      level: "unverified",
      problem: "stale",
    });
  });

  it("a hand edit to a derived fact while the source is unchanged: drifted", async () => {
    const edited = regionOf(SECTION).replace("8787", "8080");
    const v = await check(
      "derived",
      SECTION,
      edited,
      SOURCE,
      {},
      {
        pinnedValue: regionOf(SECTION),
        rev: "rev-1",
      },
    );
    expect(v).toMatchObject({ verified: false, problem: "drifted" });
  });

  it("a hand edit to a pinned fact while the source is unchanged: stale", async () => {
    const edited = PARAPHRASE.replace("8787", "8080");
    const v = await check(
      "pinned",
      SECTION,
      edited,
      SOURCE,
      {},
      {
        pinnedValue: PARAPHRASE,
        rev: "rev-1",
      },
    );
    expect(v).toMatchObject({ verified: false, problem: "stale", missingTerms: ["8080"] });
  });

  it("an extractor pointed at another section while the source is unchanged: drifted", async () => {
    const v = await check("derived", SECTION, regionOf(SECTION), SOURCE, {}, { rev: "rev-1" });
    expect(v).toMatchObject({ level: "unchanged" }); // control: pinned as is
    const moved = await check(
      "derived",
      SECTION,
      regionOf(SECTION),
      SOURCE,
      { extract: DEPLOY },
      {
        rev: "rev-1",
      },
    );
    expect(moved).toMatchObject({ verified: false, problem: "drifted" });
  });

  it("expired attestation: expired, no fetch", async () => {
    const v = await check("attested", SECTION, PARAPHRASE, SOURCE, {
      source: { kind: "attested" },
      attest: { by: "human:x", at: "2025-01-01T00:00:00Z", expires: "2026-01-01T00:00:00Z" },
    });
    expect(v).toMatchObject({ level: "unverified", problem: "expired" });
  });

  it("a fact with only plain words (pinned, source changed): unverified, not a pass", async () => {
    const live = SOURCE.replace("30s", "60s");
    expect(await check("pinned", SECTION, "It runs locally with a timeout.", live)).toMatchObject({
      level: "unverified",
      problem: "stale",
    });
  });
});

describe("known misses (term check, pinned facts)", () => {
  it("a number changed in one place but still present elsewhere in the region: terms-present", async () => {
    const live = SOURCE.replace("port 8787", "port 9090"); // `PORT=8787 npm start` remains
    const v = await check("pinned", SECTION, PARAPHRASE, live);
    // Known miss: terms are matched anywhere in the region. The level is never a verified one.
    expect(v).toMatchObject({ level: "terms-present", verified: false, problem: "stale" });
  });

  it("negated sentence: the terms still occur, so it reports terms-present (not verified)", async () => {
    const live = SOURCE.replace(
      "Requires Node.js 22.19.0.",
      "Does not require Node.js 22.19.0 any more.",
    );
    const v = await check("pinned", SECTION, PARAPHRASE, live);
    // Known miss: negation is not detected. The level is still never a verified one.
    expect(v).toMatchObject({ level: "terms-present", verified: false, problem: "stale" });
    expect(v.detail).toContain("negation");
  });
});
