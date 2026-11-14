// Plain-text output of the commands. JSON output is the report objects themselves.

import { type GapRecord, labelOf, shortRev } from "@silica/core";
import type { StoreStatus, VerifyReport } from "@silica/runtime";
import type { StoreCheck } from "@silica/store-okf";

export function renderVerify(report: VerifyReport): string {
  const failed = report.facts.filter((f) => !f.ok).length;
  const lines = [
    `Silica store "${report.store}" at ${shortRev(report.storeRevision)}: ` +
      `${count(report.facts.length, "fact")} checked, ${failed} not verified or attested.`,
  ];
  for (const fact of report.facts) {
    const { verdict } = fact;
    lines.push("", `${labelOf(verdict, fact.attestExpires)} ${oneLine(fact.title)} (${fact.key})`);
    if (verdict.source) {
      const rev = verdict.source.rev === undefined ? "" : ` at ${shortRev(verdict.source.rev)}`;
      lines.push(`  Source: ${oneLine(verdict.source.resource)}${rev}`);
    }
    lines.push(`  ${oneLine(verdict.detail)}`);
    if (verdict.liveValue !== undefined) {
      lines.push(`  Live value: ${oneLine(verdict.liveValue)}`);
    }
    if (verdict.missingTerms && verdict.missingTerms.length > 0) {
      lines.push(`  Missing terms: ${verdict.missingTerms.map(oneLine).join(", ")}`);
    }
  }
  if (report.unknown.length > 0) {
    lines.push("", `Not in the store: ${report.unknown.map(oneLine).join(", ")}`);
  }
  if (report.unchecked.length > 0) {
    lines.push(
      "",
      `Not checked, no verification mode (${report.unchecked.length}): ` +
        report.unchecked.join(", "),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderCheck(check: StoreCheck & { store: string }): string {
  const lines = [
    `Silica store "${check.store}" at ${shortRev(check.revision)}: ` +
      `${count(check.errors.length, "error")}, ${count(check.warnings.length, "warning")}.`,
  ];
  for (const issue of [...check.errors, ...check.warnings]) {
    const where = issue.file === "" ? "(store)" : issue.file;
    const at = issue.path === undefined ? "" : ` ${issue.path}`;
    lines.push(`${issue.severity}  ${where}${at}: ${oneLine(issue.message)} [${issue.rule}]`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderGaps(gaps: readonly GapRecord[]): string {
  if (gaps.length === 0) return "No knowledge gaps recorded.\n";
  const lines = [`${count(gaps.length, "knowledge gap")}:`];
  for (const gap of gaps) {
    const concept = gap.concept === undefined ? "" : ` (concept ${gap.concept})`;
    lines.push(
      "",
      `${gap.id}  ${gap.status}  ${gap.store}: ${gap.terms.join(" ") || "(no terms)"}${concept}`,
      `  asked ${count(gap.count, "time")}, ${gap.firstSeen} to ${gap.lastSeen}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export interface StoreReport extends StoreStatus {
  revision?: string;
  errors?: number;
  warnings?: number;
  /** Why the store could not be read. */
  readError?: string;
}

export interface StatusReport {
  /** Where the deployment configuration came from. */
  config: string;
  stateDir: string;
  stores: StoreReport[];
  lookups: { total: number; notCovered: number; researchNeeded: number; days: number };
  gaps: { open: number; total: number };
  /** State files that could not be read. */
  stateProblems: ReadonlyArray<{ file: string; message: string }>;
}

export function renderStatus(status: StatusReport): string {
  const lines = [`Configuration: ${status.config}`, `State: ${status.stateDir}`, "", "Stores:"];
  for (const store of status.stores) {
    const kind = store.managed ? "managed clone" : "local";
    lines.push(`  ${store.id}  ${store.root} (${kind})`);
    if (store.readError !== undefined) {
      lines.push(`    cannot be read: ${oneLine(store.readError)}`);
    } else if (store.revision !== undefined) {
      lines.push(
        `    revision ${shortRev(store.revision)}, ` +
          `${count(store.errors ?? 0, "error")}, ${count(store.warnings ?? 0, "warning")}`,
      );
    }
    if (store.lastRefresh !== undefined) lines.push(`    last refreshed ${store.lastRefresh}`);
    if (store.refreshError !== undefined) {
      lines.push(`    refresh failed: ${oneLine(store.refreshError)}`);
    }
  }
  const { lookups, gaps } = status;
  lines.push(
    "",
    `Lookups: ${lookups.total} over ${count(lookups.days, "day")} ` +
      `(${lookups.notCovered} not covered, ${lookups.researchNeeded} needing research).`,
    `Knowledge gaps: ${gaps.open} open, ${gaps.total} in all.`,
  );
  for (const problem of status.stateProblems) {
    lines.push(`State file ${problem.file} ${problem.message}.`);
  }
  return `${lines.join("\n")}\n`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
