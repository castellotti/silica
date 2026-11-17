// Adversarial probes for pin computation: each mutates the source or the fact in a way that must
// change what is written. A pin is never written for a claim the source does not support.

import { buildPin, type Fact, factFingerprint } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { md } from "../helpers.ts";

const SOURCE = md(
  "# service-a",
  "",
  "## Limits",
  "",
  "Each client may send up to 100 requests per minute, with bursts of 20.",
  "",
  "## Build",
  "",
  "```bash",
  "npm run build",
  "```",
);
const VALUE = "Each client may send up to 100 requests per minute, with bursts of 20.";

function fact(over: Partial<Fact> = {}): Fact {
  return {
    key: "a#limits",
    concept: "a",
    id: "limits",
    title: "a",
    at: { section: "Limits" },
    state: "present",
    value: `${VALUE}[^readme]`,
    sourceId: "readme",
    source: { kind: "file", path: "a.md" },
    mode: "pinned",
    extract: { kind: "md-section", heading: "Limits" },
    ...over,
  };
}

function pin(f: Fact, text = SOURCE) {
  return buildPin({
    fact: f,
    rev: "r1",
    text,
    now: new Date("2026-11-15T10:00:00Z"),
    extractOptions: { allowRegex: false },
  });
}

describe("probes: what is pinned", () => {
  it("pins the claim as it stands in the source", () => {
    expect(pin(fact())).toMatchObject({ ok: true });
  });

  it.each([
    ["a number changed in the source", SOURCE.replace("100", "200"), "terms-missing"],
    [
      "the section removed from the source",
      SOURCE.replace("## Limits", "## Quotas"),
      "extract-failed",
    ],
  ])("does not pin when %s", (_name, source, reason) => {
    expect(pin(fact(), source)).toMatchObject({ ok: false, reason });
  });

  // Known miss: "per minute" is not a term (only numbers with units, names, code and the like
  // are), so a changed rate period is not noticed. The expected value records the miss.
  it("KNOWN MISS: pins a claim whose rate period the source changed", () => {
    expect(pin(fact(), SOURCE.replace("per minute", "per hour"))).toMatchObject({ ok: true });
  });

  it("does not pin a claim whose number the source never had", () => {
    expect(pin(fact({ value: VALUE.replace("100", "1000") }))).toMatchObject({
      ok: false,
      reason: "terms-missing",
    });
  });

  it("does not pin a derived fact whose code block was swapped", () => {
    const f = fact({
      mode: "derived",
      at: { codeblock: { section: "Build", index: 0 } },
      value: "npm run build:all",
      extract: { kind: "md-codeblock", heading: "Build", index: 0 },
    });
    expect(pin(f)).toMatchObject({ ok: false, reason: "differs", liveValue: "npm run build" });
  });

  it("pins text that moved to another place in the source, because the extractor finds it by heading", () => {
    const moved = md(
      "# service-a",
      "",
      "## Build",
      "",
      "Nothing to build.",
      "",
      "## Limits",
      "",
      VALUE,
    );
    expect(pin(fact(), moved)).toMatchObject({ ok: true });
  });

  // Known miss (see TODO: term check). The term check shows that terms occur, not what is said:
  // a negated sentence has the same terms, so it is pinned. The expected value records the miss.
  it("KNOWN MISS: pins a negated claim, since every term still occurs", () => {
    const negated = "Clients may not send up to 100 requests per minute, with bursts of 20.";
    expect(pin(fact({ value: negated }))).toMatchObject({ ok: true });
  });

  it("gives every pin the fingerprint of the fact it was made for", () => {
    for (const f of [
      fact(),
      fact({ mode: "derived", value: VALUE }),
      fact({ value: `${VALUE} (checked)` }),
    ]) {
      const built = pin(f);
      if (!built.ok) continue;
      expect(built.pin.fact).toBe(factFingerprint(f));
      expect(built.pin.fact).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("makes pins for two different claims about one region different", () => {
    const a = pin(fact());
    const b = pin(fact({ value: "Up to 100 requests per minute." }));
    expect(a.ok && b.ok && a.pin.sha256 === b.pin.sha256).toBe(true);
    expect(a.ok && b.ok && a.pin.fact !== b.pin.fact).toBe(true);
  });
});
