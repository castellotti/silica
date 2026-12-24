// The `promote` command: a person's attested fact, checked against a source from now on, once the
// source holds the same value (by default where Silica proposed it upstream).

import type { PromoteResult } from "@castellotti/runtime";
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
import { json } from "./submit.ts";

const USAGE =
  "Usage: silica promote <fact-key> [--url <url> | --file <path> | --git <repo> --path <path> [--ref <ref>]] [--extract <json>] [--store <id>] [--deadline <ms>].";

export function renderPromote(r: PromoteResult): string {
  const lines = [
    `Silica store "${r.store}": ${r.outcome}${r.reason ? ` (${r.reason})` : ""}.`,
    r.detail,
  ];
  if (r.key) lines.push(`Fact: ${r.key}${r.mode ? `, checked as ${r.mode}` : ""}.`);
  if (r.missingTerms && r.missingTerms.length > 0) {
    lines.push(`Missing from the source: ${r.missingTerms.join(", ")}.`);
  }
  if (r.allow) lines.push(`To allow it, add to ${r.allow.list}: ${JSON.stringify(r.allow.rule)}`);
  if (r.storeUpdate) {
    lines.push(
      `Store update: ${r.storeUpdate.status}${r.storeUpdate.url ? ` ${r.storeUpdate.url}` : ""}`,
    );
    if (r.storeUpdate.detail) lines.push(r.storeUpdate.detail);
  }
  return `${lines.join("\n")}\n`;
}

export async function promoteCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    url: { type: "string" },
    file: { type: "string" },
    git: { type: "string" },
    path: { type: "string" },
    ref: { type: "string" },
    extract: { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const [fact, ...extra] = positionals;
  if (fact === undefined || extra.length > 0) throw new UsageError(USAGE);
  const sources = [
    typeof values.url === "string" && { kind: "http", url: values.url },
    typeof values.file === "string" && { kind: "file", path: values.file },
    typeof values.git === "string" && {
      kind: "git",
      repo: values.git,
      path: typeof values.path === "string" ? values.path : "",
      ...(typeof values.ref === "string" ? { ref: values.ref } : {}),
    },
  ].filter(Boolean);
  if (sources.length > 1) throw new UsageError(`Give at most one source. ${USAGE}`);
  if ((values.path !== undefined || values.ref !== undefined) && values.git === undefined) {
    throw new UsageError("--path and --ref go with --git.");
  }
  const store = storeOf(values);
  const result = await withEngine(values, io, (engine) =>
    engine.promote({
      fact,
      ...(sources[0] ? { source: sources[0] } : {}),
      ...(typeof values.extract === "string" ? { extract: json(values.extract, "--extract") } : {}),
      ...(store !== undefined ? { store } : {}),
      ...(typeof values.deadline === "string"
        ? { deadlineMs: positiveInt(values.deadline, "--deadline") }
        : {}),
    }),
  );
  print(io, values, result, () => renderPromote(result));
  return result.outcome === "accepted" ? EXIT.ok : EXIT.failed;
}
