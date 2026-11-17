import type { Verdict } from "@castellotti/core";
import type { CheckedFact, VerifyReport } from "@castellotti/runtime";
import { describe, expect, it } from "vitest";
import { renderVerify } from "../src/format.ts";

const base = { checkedAt: "2026-11-14T00:00:00Z", cached: false };
const passed: Verdict = {
  ...base,
  level: "re-derived",
  verified: true,
  detail: "The fact matches the current source text exactly.",
};
const unreachable: Verdict = {
  ...base,
  level: "unverified",
  verified: false,
  problem: "source-unreachable",
  detail: "The source could not be read (unreachable), so nothing was checked.",
};

function report(...facts: CheckedFact[]): VerifyReport {
  return {
    store: "main",
    storeRevision: "0123456789abcdef0123456789abcdef01234567",
    ok: facts.every((f) => f.ok),
    facts,
    unknown: [],
    unchecked: [],
  };
}

const fact = (key: string, verdict: Verdict, over: Partial<CheckedFact> = {}): CheckedFact => ({
  key,
  title: key,
  verdict,
  ok: verdict.verified,
  ...over,
});

describe("renderVerify: facts that were retried", () => {
  it("says a fact passed on the second attempt", () => {
    const out = renderVerify(report(fact("a#x", passed, { retried: true })));
    expect(out).toContain(
      "  Passed on a second attempt: the source could not be reached the first time.\n",
    );
  });

  it("says a fact failed both times", () => {
    const out = renderVerify(report(fact("a#x", unreachable, { retried: true })));
    expect(out).toContain("  Checked twice: the source could not be reached either time.\n");
    expect(out).not.toContain("Passed on a second attempt");
  });

  it("does not say the source was unreachable twice when the second attempt found something else", () => {
    const drifted: Verdict = { ...unreachable, problem: "drifted", detail: "The source changed." };
    const out = renderVerify(report(fact("a#x", drifted, { retried: true })));
    expect(out).not.toContain("either time");
    expect(out).toContain("  Checked twice: the source could not be reached the first time.\n");
  });

  it("adds nothing for a fact that was not retried", () => {
    const out = renderVerify(report(fact("a#x", passed), fact("a#y", unreachable)));
    expect(out).not.toContain("second attempt");
    expect(out).not.toContain("Checked twice");
  });
});
