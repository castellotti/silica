// What `silica_status` says: the stores and how they are doing, in counts, never in local paths.

import { type AttestationCounts, attestationSummary, shortRev } from "@castellotti/core";
import type { Engine } from "@castellotti/runtime";
import { oneLine } from "./redact.ts";

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

interface Entry {
  id: string;
  state: "available" | "unreachable";
  revision?: string;
  errors?: number;
  warnings?: number;
  lastRefresh?: string;
  problem?: string;
  write?: { mode: string; allowed: boolean };
  attestations?: AttestationCounts;
}

export async function statusReport(engine: Engine) {
  const [policies, counters, gapList] = await Promise.all([
    engine.writePolicies(),
    engine.state.counters(),
    engine.state.listGaps(),
  ]);
  const writeOf = new Map(policies.map((p) => [p.store, p.policy]));
  const stores = await Promise.all(
    engine.stores().map(async (s): Promise<Entry> => {
      const policy = writeOf.get(s.id);
      const write = policy ? { mode: policy.mode, allowed: policy.allowed } : undefined;
      const base = {
        id: s.id,
        state: s.state,
        ...(s.lastRefresh !== undefined ? { lastRefresh: s.lastRefresh } : {}),
        ...(write ? { write } : {}),
      };
      if (s.state === "unreachable") {
        return { ...base, problem: oneLine(s.refreshError ?? "unreachable") };
      }
      try {
        const [check, attestations] = await Promise.all([
          engine.check(s.id),
          engine.attestations(s.id),
        ]);
        return {
          ...base,
          revision: check.revision,
          errors: check.errors.length,
          warnings: check.warnings.length,
          ...(attestations.attested > 0 ? { attestations } : {}),
          ...(s.refreshError !== undefined ? { problem: oneLine(s.refreshError) } : {}),
        };
      } catch (e) {
        return { ...base, problem: oneLine(e instanceof Error ? e.message : String(e)) };
      }
    }),
  );
  const days = Object.values(counters.days);
  const lookups = {
    total: sum(days.map((d) => d.lookups)),
    notCovered: sum(days.map((d) => d.notCovered)),
    researchNeeded: sum(days.map((d) => d.researchNeeded)),
    days: days.length,
  };
  const gaps = { open: gapList.filter((g) => g.status === "open").length, total: gapList.length };
  const modes = [...new Set(policies.map((p) => p.policy.mode))].sort();
  const lines = stores.map(
    (s) =>
      `${s.id}: ${s.state}${s.revision ? `, revision ${shortRev(s.revision)}` : ""}` +
      `${s.errors !== undefined ? `, ${s.errors} error(s), ${s.warnings} warning(s)` : ""}` +
      `${s.write ? `, write ${s.write.mode}${s.write.allowed ? "" : " (off)"}` : ""}` +
      `${s.attestations ? `, ${attestationSummary(s.attestations)}` : ""}` +
      `${s.problem ? `. ${s.problem}` : ""}`,
  );
  return {
    summary: [
      `${stores.length} store(s):`,
      ...lines,
      `Lookups: ${lookups.total} (${lookups.notCovered} not covered) over ${lookups.days} day(s).`,
      `Gaps: ${gaps.open} open of ${gaps.total}.`,
      ...(engine.upstreamRepos > 0
        ? [`Upstream proposals: ${engine.upstreamRepos} repository(ies).`]
        : []),
    ].join("\n"),
    stores,
    directories: engine.directories().length,
    listed: engine.listed().length,
    lookups,
    gaps,
    ...(engine.upstreamRepos > 0 ? { upstream: { repos: engine.upstreamRepos } } : {}),
    capabilities: { llm: false, write: modes.length > 0 ? modes.join(",") : "disabled" },
  };
}
