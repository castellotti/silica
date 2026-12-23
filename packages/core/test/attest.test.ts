import {
  attestationCounts,
  attestationSummary,
  attestFields,
  daysToLapse,
  type Fact,
  LAPSING_DAYS,
  labelOf,
  timeOf,
  type Verdict,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";

const NOW = new Date("2026-11-12T12:00:00Z");

function attested(expires: string | undefined, ref?: string): Fact {
  return {
    key: "notes/build-server#build-server",
    concept: "notes/build-server",
    id: "build-server",
    title: "Build server",
    at: { section: "Build server" },
    state: "present",
    value: "The build server is in the second rack.",
    mode: "attested",
    source: { kind: "attested" },
    ...(expires !== undefined
      ? { attest: { by: "human:alex", at: "2026-11-01", expires, ...(ref ? { ref } : {}) } }
      : {}),
  };
}

describe("attestations lapsing soon", () => {
  it("counts whole days, rounded up, until the start of the expiry date", () => {
    expect(daysToLapse("2026-11-13", NOW)).toBe(1);
    expect(daysToLapse("2026-11-22", NOW)).toBe(10);
    expect(daysToLapse("2026-11-12", NOW)).toBeUndefined();
    expect(daysToLapse("2026-01-01", NOW)).toBeUndefined();
    expect(daysToLapse("not a date", NOW)).toBeUndefined();
  });

  it("says in how many days an attestation lapses only within the window", () => {
    expect(attestFields(attested("2026-11-22", "chat://team-notes/42"), NOW)).toEqual({
      attestExpires: "2026-11-22",
      attestRef: "chat://team-notes/42",
      attestLapsesInDays: 10,
    });
    expect(attestFields(attested("2027-06-01"), NOW)).toEqual({ attestExpires: "2027-06-01" });
    // Lapsed already: the verdict says so; there is nothing left to count down.
    expect(attestFields(attested("2026-11-01"), NOW)).toEqual({ attestExpires: "2026-11-01" });
    expect(attestFields({ ...attested(undefined), mode: "derived" as const }, NOW)).toEqual({});
    // Not served as attested (no value): its verdict is not `attested`, so no count-down either.
    expect(attestFields({ ...attested("2026-11-22"), state: "absent" }, NOW)).toEqual({
      attestExpires: "2026-11-22",
    });
    // A clock that cannot be read gives an invalid date, and nothing lapses against it.
    const broken = timeOf({
      now: () => {
        throw new Error("no clock");
      },
    });
    expect(Number.isNaN(broken.getTime())).toBe(true);
    expect(attestFields(attested("2026-11-22"), broken)).toEqual({ attestExpires: "2026-11-22" });
  });

  it("labels an attestation lapsing soon", () => {
    const verdict = { level: "attested", verified: false } as Verdict;
    expect(labelOf(verdict, { attestExpires: "2026-11-22", attestLapsesInDays: 10 })).toBe(
      "[ATTESTED until 2026-11-22, lapses in 10 days]",
    );
    expect(labelOf(verdict, { attestExpires: "2026-11-13", attestLapsesInDays: 1 })).toBe(
      "[ATTESTED until 2026-11-13, lapses in 1 day]",
    );
    expect(labelOf(verdict, { attestExpires: "2027-06-01" })).toBe("[ATTESTED until 2027-06-01]");
    expect(labelOf(verdict)).toBe("[ATTESTED]");
  });

  it("counts a store's attested facts by how close they are to lapsing", () => {
    const facts = [
      attested("2027-06-01"),
      attested("2026-11-22"),
      attested("2026-11-01"),
      attested(undefined),
      { ...attested("2027-06-01"), state: "absent" as const },
      { ...attested(undefined), mode: "derived" as const },
    ];
    const counts = attestationCounts(facts, NOW);
    expect(counts).toEqual({ attested: 5, lapsing: 1, lapsed: 3 });
    expect(attestationSummary(counts)).toBe(
      `5 attested facts, 1 lapsing within ${LAPSING_DAYS} days, 3 lapsed`,
    );
    expect(attestationSummary(attestationCounts([], NOW))).toBeUndefined();
  });
});
