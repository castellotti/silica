// The `propose` command: a person's attested fact, proposed as an edit of one markdown section of
// the repository it is about (one the deployment lists), with the text the caller gives.

import type { ProposeResult } from "@castellotti/runtime";
import {
  EXIT,
  helped,
  type Io,
  parse,
  positiveInt,
  print,
  readTextFile,
  storeOf,
  UsageError,
  withEngine,
} from "./common.ts";

const USAGE =
  "Usage: silica propose <fact-key> --repo <url> --path <file.md> (--append <heading> | --replace <heading>) (--text <text> | --text-file <file>) [--level <n>] [--ref <branch>] [--store <id>] [--deadline <ms>].";

export async function proposeCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    repo: { type: "string" },
    path: { type: "string" },
    ref: { type: "string" },
    append: { type: "string" },
    replace: { type: "string" },
    level: { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const [fact, ...extra] = positionals;
  if (fact === undefined || extra.length > 0) throw new UsageError(USAGE);
  const { repo, path, append, replace } = values;
  if (typeof repo !== "string" || typeof path !== "string") {
    throw new UsageError(`--repo and --path name the file. ${USAGE}`);
  }
  if ((typeof append === "string") === (typeof replace === "string")) {
    throw new UsageError(`Give one of --append or --replace. ${USAGE}`);
  }
  if ((values.text === undefined) === (values["text-file"] === undefined)) {
    throw new UsageError(`Give one of --text or --text-file. ${USAGE}`);
  }
  const text =
    typeof values["text-file"] === "string"
      ? await readTextFile(io, values["text-file"])
      : String(values.text);
  const store = storeOf(values);
  const result = await withEngine(
    values,
    io,
    (engine) =>
      engine.propose({
        fact,
        target: { repo, path, ...(typeof values.ref === "string" ? { ref: values.ref } : {}) },
        edit: {
          kind: typeof append === "string" ? "append-section" : "replace-section",
          heading: typeof append === "string" ? append : replace,
          ...(typeof values.level === "string"
            ? { level: positiveInt(values.level, "--level") }
            : {}),
          text,
        },
        ...(store !== undefined ? { store } : {}),
        ...(typeof values.deadline === "string"
          ? { deadlineMs: positiveInt(values.deadline, "--deadline") }
          : {}),
      }),
    // The command names the fact, the repository, the file and the text in full: running it is
    // the confirmation a store's `write.confirm: interactive` asks for.
    { confirm: async () => true },
  );
  print(io, values, result, () => renderPropose(result));
  return result.outcome === "proposed" ? EXIT.ok : EXIT.failed;
}

export function renderPropose(r: ProposeResult): string {
  const lines = [
    `Silica store "${r.store}": ${r.outcome}${r.reason ? ` (${r.reason})` : ""}.`,
    r.detail,
  ];
  if (r.target) {
    lines.push(
      `Section: ${"#".repeat(r.target.level)} ${r.target.heading} in ${r.target.path}${r.mode ? `, holds the fact (${r.mode})` : ""}.`,
    );
  }
  if (r.missingTerms && r.missingTerms.length > 0) {
    lines.push(`Missing from the section: ${r.missingTerms.join(", ")}.`);
  }
  if (r.proposal && r.outcome === "proposed") {
    lines.push(`Branch: ${r.proposal.branch}${r.proposal.url ? `, ${r.proposal.url}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}
