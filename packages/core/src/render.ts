// The plain-text rendering of a lookup. Every fact leads with its label, so an unverified value is
// never shown without one.

import {
  type AttestationCounts,
  LAPSING_DAYS,
  type ListedHint,
  type LookupFact,
  type LookupResult,
  type Problem,
  type Verdict,
} from "./model.ts";

/** What each problem means, in the label of an unverified fact. */
const PROBLEM_LABELS: Readonly<Record<Problem, string>> = {
  drifted: "source changed",
  stale: "source changed, terms missing",
  expired: "attestation expired",
  "source-unreachable": "source unreachable",
  "source-not-allowed": "source not allowed",
  "no-source": "no source",
  "extract-failed": "source region not found",
  "not-covered": "not in the store",
  deadline: "time limit reached",
};

/**
 * The label a fact is shown with: `[VERIFIED: re-derived]`, `[TERMS PRESENT — not verified]`,
 * `[ATTESTED until 2027-01-01]`, `[ATTESTED until 2027-01-01, lapses in 3 days]`,
 * `[UNVERIFIED: source changed]`, …
 */
export function labelOf(
  verdict: Verdict,
  attest: Pick<LookupFact, "attestExpires" | "attestLapsesInDays"> = {},
): string {
  switch (verdict.level) {
    case "re-derived":
    case "unchanged":
      // A verified level always carries `verified: true`; anything else is shown as unverified.
      return verdict.verified ? `[VERIFIED: ${verdict.level}]` : "[UNVERIFIED: not checked]";
    case "terms-present":
      return "[TERMS PRESENT — not verified]";
    case "attested":
      return attest.attestExpires === undefined
        ? "[ATTESTED]"
        : `[ATTESTED until ${attest.attestExpires}${lapsing(attest.attestLapsesInDays)}]`;
    default:
      return `[UNVERIFIED: ${verdict.problem ? PROBLEM_LABELS[verdict.problem] : "not checked"}]`;
  }
}

/** `, lapses in 3 days` for an attestation lapsing soon; nothing otherwise. */
function lapsing(days: number | undefined): string {
  return days === undefined ? "" : `, lapses in ${plural(days, "day")}`;
}

/**
 * `3 attested facts, 1 lapsing within 30 days, 0 lapsed`: how a store's attestations stand, for a
 * status line; undefined for a store with none.
 */
export function attestationSummary(counts: AttestationCounts): string | undefined {
  if (counts.attested === 0) return undefined;
  return (
    `${plural(counts.attested, "attested fact")}, ` +
    `${counts.lapsing} lapsing within ${LAPSING_DAYS} days, ${counts.lapsed} lapsed`
  );
}

/** A lookup result before rendering. */
export type RenderInput = Omit<LookupResult, "summary" | "capabilities">;

/** `1 fact`, `2 facts`. */
export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Renders a lookup as plain text. */
export function renderLookup(input: RenderInput): string {
  const lines: string[] = [];
  const count = input.facts.length;
  const gaps = input.gaps.length;
  lines.push(
    `Silica store "${input.store}" at ${shortRev(input.storeRevision)}: ` +
      `${plural(count, "fact")}, ${gaps > 0 ? `${plural(gaps, "known gap")}, ` : ""}` +
      `coverage ${input.coverage}.`,
  );
  if (count === 0 && gaps === 0) {
    lines.push("", `No facts in this store match the ${input.queries ? "queries" : "query"}.`);
  }
  // With several searches, each fact and gap says which search brought it.
  const searchOf = new Map(
    (input.queries ?? []).flatMap((q) => q.keys.map((key) => [key, q.query] as const)),
  );
  const from = (key: string) => {
    const query = searchOf.get(key);
    return query === undefined ? "" : ` [search: ${quoted(query)}]`;
  };
  for (const fact of input.facts) {
    const { verdict } = fact;
    lines.push(
      "",
      `${labelOf(verdict, fact)} ${oneLine(fact.title)} (${fact.key})${from(fact.key)}`,
    );
    if (fact.value.trim() === "") lines.push("  (no value in the store)");
    else lines.push(...indent(fact.value));
    if (verdict.liveValue !== undefined) {
      lines.push("  Live value from the source:", ...indent(verdict.liveValue, "    "));
    }
    if (fact.storeUpdate) {
      lines.push(
        `  Store update: ${fact.storeUpdate.status}${fact.storeUpdate.url ? ` ${oneLine(fact.storeUpdate.url)}` : ""}`,
      );
      for (const op of fact.storeUpdate.recipe ?? []) {
        lines.push(
          `    ${op.op} ${oneLine("branch" in op ? op.branch : op.head)}${"path" in op ? ` ${oneLine(op.path)}` : ""}`,
        );
      }
    }
    const source = verdict.source;
    if (source) {
      const rev = source.rev === undefined ? "" : ` at ${shortRev(source.rev)}`;
      lines.push(`  Source: ${oneLine(source.resource)}${rev}`);
    }
    lines.push(
      `  ${oneLine(verdict.detail)}${verdict.cached ? " (from the verification cache)" : ""}`,
    );
    if (verdict.missingTerms && verdict.missingTerms.length > 0) {
      lines.push(`  Missing terms: ${verdict.missingTerms.map(oneLine).join(", ")}`);
    }
  }
  if (gaps > 0) {
    lines.push("", "Known gaps (the store has no value for these):");
    for (const gap of input.gaps) {
      lines.push(`  ${labelOf(gap.verdict)} ${oneLine(gap.title)} (${gap.key})${from(gap.key)}`);
    }
  }
  if (input.research) lines.push("", researchLine(input.research));
  if (input.listed) lines.push(...renderListed(input.listed));
  return `${lines.join("\n")}\n`;
}

/** The research directive of a lookup, naming the search it is about when there were several. */
export function researchLine(research: NonNullable<LookupResult["research"]>): string {
  const about = research.query === undefined ? "" : ` for the search ${quoted(research.query)}`;
  return `Research needed (${research.gapId})${about}: ${research.directive}`;
}

/** A search as shown in text: on one line, in double quotes. */
function quoted(query: string): string {
  return `"${oneLine(query)}"`;
}

/** Lines naming listed stores that may cover a query but are not available here. */
export function renderListed(listed: readonly ListedHint[]): string[] {
  if (listed.length === 0) return [];
  return [
    "",
    "Not available here, but listed in a directory and possibly relevant:",
    ...listed.map(
      (s) =>
        `  ${oneLine(s.id)}: ${oneLine(s.title)} (${s.audience}) — access: ${oneLine(s.access)}`,
    ),
  ];
}

/**
 * Each line of a value, indented, so no value line can pass for a label line. Blank lines before
 * and after the value are left out.
 */
function indent(text: string, by = "  "): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] as string).trim() === "") start++;
  while (end > start && (lines[end - 1] as string).trim() === "") end--;
  return lines.slice(start, end).map((line) => `${by}${line}`);
}

export function oneLine(text: string): string {
  // Control characters (escape sequences included) never reach a terminal or a log line.
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** A commit id or `sha256:` content hash, shortened to 12 hex digits. */
export function shortRev(rev: string): string {
  const hash = /^(sha256:)?([0-9a-f]{40,64})$/.exec(rev);
  return hash ? `${hash[1] ?? ""}${(hash[2] as string).slice(0, 12)}` : rev;
}
