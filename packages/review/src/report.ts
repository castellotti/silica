// The result of `verify-pr`: one outcome per changed fact, the changes outside any fact, privacy
// findings, and the two renderings (JSON, markdown). The check never merges anything.

import type { Fact, StoreConfig, Verdict } from "@castellotti/core";
import type { OutsideChange } from "./diff.ts";

export const FACT_RESULTS = [
  "pass-rederived",
  "pass-pinned",
  "attested",
  "fail",
  "outside-fact",
] as const;
export type FactResult = (typeof FACT_RESULTS)[number];

export interface FactCheck {
  key: string;
  result: FactResult;
  detail: string;
  source?: { resource: string; rev?: string };
}

export interface PrReport {
  store: string;
  base: string;
  head: string;
  /** No fact failed and nothing violated privacy. The exit code is 0 exactly then. */
  ok: boolean;
  /** Every changed fact was re-derived, and nothing changed outside a fact. */
  automergeEligible: boolean;
  /** The label a runner sets: `silica:auto` or `silica:needs-human`. */
  label: "silica:auto" | "silica:needs-human";
  facts: FactCheck[];
  outside: OutsideChange[];
  privacy: Array<{ where: string; message: string }>;
}

/** What the verdict of the head's fact, read from its source now, means for the change. */
export function classify(
  fact: Fact,
  verdict: Verdict,
  _config: StoreConfig,
): Pick<FactCheck, "result" | "detail" | "source"> {
  const source = verdict.source
    ? {
        resource: verdict.source.resource,
        ...(verdict.source.rev ? { rev: verdict.source.rev } : {}),
      }
    : undefined;
  const out = (result: FactResult, detail: string) => ({
    result,
    detail,
    ...(source ? { source } : {}),
  });
  if (fact.state !== "present") {
    return out("outside-fact", "the fact has no value in the change, so there is nothing to check");
  }
  if (fact.mode === "attested") {
    return verdict.level === "attested" && verdict.problem === undefined
      ? out("attested", "attested by a person; not checked against a source")
      : out("fail", verdict.detail);
  }
  if (fact.mode === "pinned") {
    return verdict.verified
      ? out("pass-pinned", "the pinned region still matches its source")
      : out("fail", verdict.detail);
  }
  if (verdict.level === "re-derived" && verdict.problem === undefined) {
    return out("pass-rederived", "the value is what its source says now");
  }
  return out("fail", verdict.detail);
}

export function buildReport(input: {
  store: string;
  base: string;
  head: string;
  facts: FactCheck[];
  outside: OutsideChange[];
  privacy: PrReport["privacy"];
}): PrReport {
  // A changed fact the check could not place counts as outside a fact.
  const outside = [...input.outside];
  for (const f of input.facts) {
    if (f.result === "outside-fact") outside.push({ path: f.key, reason: f.detail });
  }
  const failed = input.facts.some((f) => f.result === "fail");
  const ok = !failed && input.privacy.length === 0;
  const eligible =
    ok &&
    input.facts.length > 0 &&
    input.facts.every((f) => f.result === "pass-rederived") &&
    outside.length === 0;
  return {
    store: input.store,
    base: input.base,
    head: input.head,
    ok,
    automergeEligible: eligible,
    label: eligible ? "silica:auto" : "silica:needs-human",
    facts: input.facts,
    outside,
    privacy: input.privacy,
  };
}

const ICON: Record<FactResult, string> = {
  "pass-rederived": "pass (re-derived)",
  "pass-pinned": "pass (pinned)",
  attested: "attested",
  fail: "FAIL",
  "outside-fact": "outside a fact",
};

const short = (rev: string) => (rev.length > 12 ? rev.slice(0, 12) : rev);

/** The report as markdown, for a comment or a job summary. */
export function renderMarkdown(report: PrReport): string {
  const lines = [
    `## Silica check: ${report.ok ? "passed" : "FAILED"}${report.ok && !report.automergeEligible ? " (needs a person)" : ""}`,
    "",
    `Store \`${report.store}\`, ${short(report.base)}..${short(report.head)}. Label: \`${report.label}\`. Auto-merge eligible: ${report.automergeEligible ? "yes" : "no"}.`,
    "",
  ];
  if (report.facts.length === 0) lines.push("No fact changed.", "");
  else {
    lines.push("| Fact | Result | Detail |", "| --- | --- | --- |");
    for (const f of report.facts) {
      const at = f.source
        ? ` (${f.source.resource}${f.source.rev ? ` at ${short(f.source.rev)}` : ""})`
        : "";
      lines.push(`| \`${f.key}\` | ${ICON[f.result]} | ${cell(f.detail)}${cell(at)} |`);
    }
    lines.push("");
  }
  if (report.outside.length > 0) {
    lines.push("Changes outside a fact (a person must read these):", "");
    for (const o of report.outside) lines.push(`- \`${o.path}\`: ${o.reason}`);
    lines.push("");
  }
  if (report.privacy.length > 0) {
    lines.push("Privacy findings (the check fails):", "");
    for (const p of report.privacy) lines.push(`- ${p.where}: ${p.message}`);
    lines.push("");
  }
  lines.push("This check repeats each fact's derivation from its source with no cache.", "");
  return lines.join("\n");
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderJson(report: PrReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
