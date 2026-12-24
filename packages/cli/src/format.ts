// Plain-text output of the commands. JSON output is the report objects themselves.

import {
  type AttestationCounts,
  attestationSummary,
  type GapRecord,
  labelOf,
  oneLine,
  shortRev,
} from "@castellotti/core";
import type {
  Clash,
  DirectoryStatus,
  GenerateReport,
  ListedStore,
  PinReport,
  StoreStatus,
  UncheckedReason,
  VerifyReport,
} from "@castellotti/runtime";
import type { StoreCheck } from "@castellotti/store-okf";

/** Why a fact was not checked, in the order the report lists the reasons. */
const UNCHECKED: ReadonlyArray<readonly [UncheckedReason, string]> = [
  ["placeholder", "the store holds a placeholder"],
  ["absent", "the fact's place in its concept does not exist"],
  ["no-mode", "no verification mode"],
];

export function renderVerify(report: VerifyReport): string {
  const failed = report.facts.filter((f) => !f.ok).length;
  const lines = [
    `Silica store "${report.store}" at ${shortRev(report.storeRevision)}: ` +
      `${count(report.facts.length, "fact")} checked, ${failed} not verified or attested.`,
  ];
  for (const fact of report.facts) {
    const { verdict } = fact;
    lines.push("", `${labelOf(verdict, fact)} ${oneLine(fact.title)} (${fact.key})`);
    if (verdict.source) {
      const rev = verdict.source.rev === undefined ? "" : ` at ${shortRev(verdict.source.rev)}`;
      lines.push(`  Source: ${oneLine(verdict.source.resource)}${rev}`);
    }
    lines.push(`  ${oneLine(verdict.detail)}`);
    if (fact.retried) {
      lines.push(
        fact.ok
          ? "  Passed on a second attempt: the source could not be reached the first time."
          : verdict.problem === "source-unreachable"
            ? "  Checked twice: the source could not be reached either time."
            : "  Checked twice: the source could not be reached the first time.",
      );
    }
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
  for (const [reason, text] of UNCHECKED) {
    const keys = report.unchecked.filter((u) => u.reason === reason).map((u) => u.key);
    if (keys.length === 0) continue;
    lines.push("", `Not checked, ${text} (${keys.length}):`);
    for (const key of keys) lines.push(`  ${oneLine(key)}`);
  }
  return `${lines.join("\n")}\n`;
}

const PIN_LABEL = {
  set: "PIN",
  current: "CURRENT",
  compared: "COMPARED",
  skipped: "SKIPPED",
  refused: "NOT PINNED",
} as const;

export function renderPin(report: PinReport): string {
  const tally = (action: string) => report.facts.filter((f) => f.action === action).length;
  const set = tally("set");
  const lines = [
    `Silica store "${report.store}" at ${shortRev(report.storeRevision)}: ` +
      `${count(report.facts.length, "fact")} looked at, ${set} ${report.write ? "pinned" : "to pin"}, ` +
      `${tally("current")} already current, ${tally("refused")} not pinned.`,
  ];
  for (const fact of report.facts) {
    if (fact.action === "skipped") continue;
    const label = fact.action === "set" && report.write ? "PINNED" : PIN_LABEL[fact.action];
    lines.push("", `[${label}] ${oneLine(fact.key)}${fact.mode ? ` (${fact.mode})` : ""}`);
    lines.push(`  ${oneLine(fact.detail)}`);
    if (fact.termCheck) {
      const missing =
        fact.termCheck.missing.length > 0
          ? `; missing: ${fact.termCheck.missing.map(oneLine).join(", ")}`
          : "";
      lines.push(`  Terms: ${fact.termCheck.terms} checked${missing}.`);
    }
    if (fact.pin && fact.action === "set") {
      lines.push(
        `  Pin: sha256 ${fact.pin.sha256.slice(0, 12)}…, revision ${shortRev(fact.pin.rev ?? "")}`,
      );
    }
  }
  const skipped = report.facts.filter((f) => f.action === "skipped");
  if (skipped.length > 0) {
    lines.push("", `Skipped, nothing to pin (${skipped.length}):`);
    for (const f of skipped) lines.push(`  ${oneLine(f.key)}: ${oneLine(f.detail)}`);
  }
  if (report.unknown.length > 0) {
    lines.push("", `Not in the store: ${report.unknown.map(oneLine).join(", ")}`);
  }
  if (report.write) {
    lines.push(
      "",
      report.files.length > 0
        ? `Wrote ${report.files.join(", ")}. Nothing was committed.`
        : "Nothing was written.",
    );
  } else if (set > 0) {
    lines.push("", "Nothing was changed. Run again with --write to write the pins.");
  }
  return `${lines.join("\n")}\n`;
}

const GENERATE_LABEL = {
  created: "NEW",
  updated: "UPDATED",
  unchanged: "UNCHANGED",
  placeholder: "GONE FROM SOURCE",
  kept: "KEPT",
  refused: "NOT GENERATED",
} as const;

export function renderGenerate(report: GenerateReport): string {
  const facts = report.concepts.flatMap((c) => c.facts);
  const tally = (action: string) => facts.filter((f) => f.action === action).length;
  const done = report.write ? "written" : "to write";
  const lines = [
    `Silica store "${report.store}" at ${shortRev(report.storeRevision)}: ` +
      `${count(report.concepts.length, "concept")}, ${count(facts.length, "fact")}: ` +
      `${tally("created")} new, ${tally("updated")} updated, ${tally("unchanged")} unchanged, ${tally("placeholder")} gone from the source, ` +
      `${tally("kept")} kept, ${tally("refused")} not generated; ${count(report.files.length, "file")} ${done}.`,
  ];
  for (const concept of report.concepts) {
    lines.push(
      "",
      `${concept.created ? "New concept" : "Concept"} ${oneLine(concept.concept)} from ${oneLine(concept.source)}`,
    );
    for (const fact of concept.facts) {
      if (fact.action === "unchanged") continue;
      lines.push(
        `  [${GENERATE_LABEL[fact.action]}] ${oneLine(fact.key)}: ${oneLine(fact.detail)}`,
      );
    }
    for (const left of concept.skipped) {
      lines.push(`  [LEFT OUT] ${oneLine(left.what)}: ${oneLine(left.reason)}`);
    }
  }
  if (report.problems.length > 0) {
    lines.push("", `Sources with a problem (${report.problems.length}):`);
    for (const p of report.problems) lines.push(`  ${oneLine(p.source)}: ${oneLine(p.detail)}`);
  }
  if (report.write) {
    lines.push(
      "",
      report.files.length > 0
        ? `Wrote ${report.files.join(", ")}. Nothing was committed.`
        : "Nothing was written.",
    );
  } else if (report.files.length > 0) {
    lines.push("", "Nothing was changed. Run again with --write to write these files.");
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
      `  asked ${count(gap.count, "time")}, ${gap.firstSeen} to ${gap.lastSeen}` +
        (gap.attempts ? `, researched ${count(gap.attempts, "time")}` : ""),
    );
    if (gap.status === "needs-allowlist" && gap.host) {
      lines.push(`  needs the host ${gap.host} on the store's allowlist`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface StoreReport extends StoreStatus {
  revision?: string;
  errors?: number;
  warnings?: number;
  /** How its attested facts stand, when it has any. */
  attestations?: AttestationCounts;
  /** Why the store could not be read. */
  readError?: string;
}

export interface StatusReport {
  /** Where the deployment configuration came from. */
  config: string;
  stateDir: string;
  stores: StoreReport[];
  directories: DirectoryStatus[];
  /** Stores a directory lists that are not available here. */
  listed: ListedStore[];
  /** Directory entries ignored because another store has their id. */
  clashes: Clash[];
  lookups: { total: number; notCovered: number; researchNeeded: number; days: number };
  gaps: { open: number; total: number };
  /** The repositories attested facts may be proposed to (`upstream.repos`), when any are. */
  upstream?: string[];
  /** State files that could not be read. */
  stateProblems: ReadonlyArray<{ file: string; message: string }>;
}

export function renderStatus(status: StatusReport): string {
  const lines = [`Configuration: ${status.config}`, `State: ${status.stateDir}`, "", "Stores:"];
  for (const store of status.stores) {
    lines.push(`  ${store.id}  ${storeLine(store)}`);
    if (store.state === "unreachable") {
      lines.push(`    unreachable: ${oneLine(store.refreshError ?? "unknown reason")}`);
      continue;
    }
    if (store.readError !== undefined) {
      lines.push(`    cannot be read: ${oneLine(store.readError)}`);
    } else if (store.revision !== undefined) {
      lines.push(
        `    revision ${shortRev(store.revision)}, ` +
          `${count(store.errors ?? 0, "error")}, ${count(store.warnings ?? 0, "warning")}`,
      );
    }
    if (store.attestations !== undefined) {
      lines.push(`    ${attestationSummary(store.attestations)}`);
    }
    if (store.lastRefresh !== undefined) lines.push(`    last refreshed ${store.lastRefresh}`);
    if (store.refreshError !== undefined) {
      lines.push(`    refresh failed: ${oneLine(store.refreshError)}`);
    }
  }
  lines.push(...directoryLines(status.directories, status.listed, status.clashes));
  const { lookups, gaps } = status;
  lines.push(
    "",
    `Lookups: ${lookups.total} over ${count(lookups.days, "day")} ` +
      `(${lookups.notCovered} not covered, ${lookups.researchNeeded} needing research).`,
    `Knowledge gaps: ${gaps.open} open, ${gaps.total} in all.`,
  );
  if (status.upstream !== undefined) {
    lines.push(`Upstream proposals to: ${status.upstream.join(", ")}.`);
  }
  for (const problem of status.stateProblems) {
    lines.push(`State file ${problem.file} ${problem.message}.`);
  }
  return `${lines.join("\n")}\n`;
}

/** `available, managed clone from a directory`-style description of a store. */
function storeLine(store: StoreStatus): string {
  const kind = store.managed ? "managed clone" : "local";
  const origin = store.origin === "directory" ? ", from a directory" : "";
  return `${store.state} (${kind}${origin}) ${store.root}`;
}

function directoryLines(
  directories: readonly DirectoryStatus[],
  listed: readonly ListedStore[],
  clashes: readonly Clash[],
): string[] {
  const lines: string[] = [];
  if (directories.length > 0) {
    lines.push("", "Directories:");
    for (const d of directories) {
      const branch = d.branch === undefined ? "" : ` (${d.branch})`;
      const auto = d.autoClone ? ", clones what it lists" : "";
      lines.push(`  ${d.remote}${branch}  ${d.state}, ${count(d.entries, "entry")}${auto}`);
      if (d.problem !== undefined) lines.push(`    ${oneLine(d.problem)}`);
    }
  }
  if (listed.length > 0) {
    lines.push("", "Listed, not available here:");
    for (const l of listed) {
      lines.push(
        `  ${oneLine(l.id)}  ${oneLine(l.title)} (${l.audience}) — access: ${oneLine(l.access)}`,
      );
    }
  }
  for (const c of clashes) {
    lines.push("", `Ignored entry of ${c.directory}: ${oneLine(c.message)}`);
  }
  return lines;
}

export interface StoreListReport {
  config: string;
  /** The ids a call without a store uses; empty when it searches every available store. */
  default: string[];
  stores: Array<StoreStatus & { default: boolean }>;
  listed: ListedStore[];
  clashes: Clash[];
}

export function renderStoreList(report: StoreListReport): string {
  const lines = [`Configuration: ${report.config}`, "", "Stores:"];
  if (report.stores.length === 0) lines.push("  (none)");
  for (const store of report.stores) {
    lines.push(`${store.default ? "*" : " "} ${store.id}  ${storeLine(store)}`);
    if (store.refreshError !== undefined) {
      lines.push(`    ${oneLine(store.refreshError)}`);
    }
  }
  if (report.listed.length > 0) {
    lines.push("", "Listed in a directory, not available here:");
    for (const l of report.listed) {
      lines.push(
        `  ${oneLine(l.id)}  ${oneLine(l.title)} (${l.audience}) — access: ${oneLine(l.access)}`,
        `    add it with: silica store add ${oneLine(l.id)}`,
      );
    }
  }
  for (const c of report.clashes) {
    lines.push("", `Ignored entry of ${c.directory}: ${oneLine(c.message)}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface WhichReport {
  config: string;
  stores: string[];
  source: "argument" | "SILICA_STORE" | "project" | "registry" | "only-store" | "all-available";
}

const SOURCE_TEXT: Record<WhichReport["source"], string> = {
  argument: "--store",
  SILICA_STORE: "SILICA_STORE",
  project: "the project's .silica.yaml",
  registry: "the registry's active store",
  "only-store": "the only store",
  "all-available": "no default is set, so every available store",
};

export function renderWhich(report: WhichReport): string {
  const names = report.stores.length === 0 ? "(none)" : report.stores.join(", ");
  return `${names} — from ${SOURCE_TEXT[report.source]}.\n`;
}

export interface DirectoryListReport {
  config: string;
  directories: DirectoryStatus[];
  listed: ListedStore[];
}

export function renderDirectories(report: DirectoryListReport): string {
  if (report.directories.length === 0) return "No directories.\n";
  const lines = directoryLines(report.directories, report.listed, []).slice(1);
  return `${lines.join("\n")}\n`;
}

function count(n: number, noun: string): string {
  if (n === 1) return `${n} ${noun}`;
  return `${n} ${/[^aeiou]y$/.test(noun) ? `${noun.slice(0, -1)}ies` : `${noun}s`}`;
}
