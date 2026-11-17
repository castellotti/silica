// The `research` command: work through the open knowledge gaps with the configured research
// adapter. The adapter proposes; every finding goes through the submit gate, which fetches the
// cited source itself. Without an adapter the command says so and does nothing.

import type { GapResult, ResearchReport } from "@castellotti/runtime";
import {
  EXIT,
  helped,
  type Io,
  parse,
  positiveInt,
  print,
  storeOf,
  UsageError,
  withEngine,
} from "./common.ts";

export function renderResearch(report: ResearchReport): string {
  const lines: string[] = [];
  if (report.note) lines.push(report.note);
  if (report.gaps.length === 0 && !report.note) {
    lines.push(`Silica store "${report.store}": no open gap to research.`);
  }
  for (const gap of report.gaps) lines.push(...gapLines(gap));
  if (report.remaining > 0) {
    lines.push(
      `${report.remaining} more open gap${report.remaining === 1 ? "" : "s"}: run again, or raise --limit.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function gapLines(gap: GapResult): string[] {
  const lines = [`${gap.id}  ${gap.status}  ${gap.terms.join(" ")}`, `  ${gap.detail}`];
  if (gap.findings > 0) {
    const taken = gap.results.filter((r) => r.outcome === "accepted").length;
    lines.push(`  ${gap.findings} found, ${taken} accepted by the gate.`);
  }
  for (const r of gap.results) {
    if (r.storeUpdate?.url) lines.push(`  ${r.storeUpdate.status}: ${r.storeUpdate.url}`);
  }
  if (gap.host) lines.push(`  To use it, allow ${gap.host} in the store's .silica/config.yaml.`);
  return lines;
}

export async function researchCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    limit: { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length !== 1 || positionals[0] !== "run") {
    throw new UsageError(
      "Usage: silica research run [--store <id>] [--limit <n>] [--deadline <ms>].",
    );
  }
  const limit = values.limit !== undefined ? positiveInt(values.limit, "--limit") : undefined;
  const deadlineMs =
    values.deadline !== undefined ? positiveInt(values.deadline, "--deadline") : undefined;
  const store = storeOf(values);
  const report = await withEngine(
    values,
    io,
    async (engine) => {
      if (!engine.canResearch) {
        const adapter = engine.config.research.adapter;
        throw new UsageError(
          adapter === "none"
            ? "No research adapter is configured (research.adapter is none in the deployment configuration), so there is nothing to run. Gaps stay recorded; see 'silica gaps list'."
            : `The research adapter '${adapter}' is configured, but this version of Silica has no adapter by that name yet.`,
        );
      }
      return engine.research({
        ...(store !== undefined ? { store } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(deadlineMs !== undefined ? { deadlineMs } : {}),
      });
    },
    io.researcher ? { researcher: io.researcher } : {},
  );
  print(io, values, report, () => renderResearch(report));
  return EXIT.ok;
}
