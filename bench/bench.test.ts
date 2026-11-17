import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, LABELS } from "./cases.ts";
import { report, scoreAll, wilson } from "./run.ts";

describe("the benchmark", () => {
  it("has unique, labelled cases", () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) expect(LABELS).toContain(c.label);
  });

  it("publishes the numbers a fresh run gives", async () => {
    const committed = await readFile(join(import.meta.dirname, "RESULTS.md"), "utf8");
    expect(committed).toBe(report(await scoreAll()));
  });

  it("never accepts a source that is gone or a fact whose source moved, by any method", async () => {
    for (const row of await scoreAll()) {
      if (row.case.label !== "source-gone" && row.case.label !== "source-moved") continue;
      for (const outcome of Object.values(row.outcomes)) {
        if (outcome.applicable) expect(outcome.accepted).toBe(false);
      }
    }
  });

  it("computes a Wilson interval", () => {
    const [lo, hi] = wilson(0, 10);
    expect(lo).toBe(0);
    expect(hi).toBeCloseTo(27.8, 0);
    expect(wilson(0, 0)).toEqual([0, 100]);
  });
});
