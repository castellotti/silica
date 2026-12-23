// The `submit` command: a value with the source it was found in, for the store to check and take.

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_SUBMIT_VALUE } from "@castellotti/core";
import type { SubmitResult } from "@castellotti/runtime";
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

export function renderSubmit(r: SubmitResult): string {
  const lines = [
    `Silica store "${r.store}": ${r.outcome}${r.reason ? ` (${r.reason})` : ""}.`,
    r.detail,
  ];
  if (r.key) {
    const how =
      r.mode === "attested" ? ", a person's word" : r.mode ? `, checked as ${r.mode}` : "";
    lines.push(`Fact: ${r.key}${how}.`);
  }
  if (r.missingTerms && r.missingTerms.length > 0)
    lines.push(`Missing from the source: ${r.missingTerms.join(", ")}.`);
  if (r.storeUpdate) {
    lines.push(
      `Store update: ${r.storeUpdate.status}${r.storeUpdate.url ? ` ${r.storeUpdate.url}` : ""}`,
    );
    if (r.storeUpdate.detail) lines.push(r.storeUpdate.detail);
  }
  return `${lines.join("\n")}\n`;
}

/** The exit code of a submission: ok when the store took it or already held it. */
export function submitExit(r: SubmitResult): number {
  return r.outcome === "accepted" || r.outcome === "no-change" ? EXIT.ok : EXIT.failed;
}

function json(text: string, flag: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${flag} is not valid JSON.`);
  }
}

export async function submitCommand(args: readonly string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    target: { type: "string" },
    gap: { type: "string" },
    title: { type: "string" },
    value: { type: "string" },
    "value-file": { type: "string" },
    url: { type: "string" },
    file: { type: "string" },
    git: { type: "string" },
    path: { type: "string" },
    ref: { type: "string" },
    extract: { type: "string" },
    attested: { type: "boolean" },
    expires: { type: "string" },
    "attest-ref": { type: "string" },
    said: { type: "string" },
    as: { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const usage =
    "Usage: silica submit --target <fact-key|concept> (--value <text> | --value-file <file>) (--url <url> | --file <path> | --git <repo> --path <path> [--ref <ref>] | --attested --expires <date> --as <label> [--attest-ref <ref>] [--said <words>]) [--extract <json>] [--title <text>] [--gap <id>].";
  let value = typeof values.value === "string" ? values.value : undefined;
  if (typeof values["value-file"] === "string") {
    if (value !== undefined) throw new UsageError("Give --value or --value-file, not both.");
    const file = resolve(io.cwd, values["value-file"]);
    const info = await stat(file).catch(() => {
      throw new UsageError(`Cannot read ${values["value-file"]}.`);
    });
    if (!info.isFile() || info.size > MAX_SUBMIT_VALUE * 4) {
      throw new UsageError(`${values["value-file"]} is not a file of a reasonable size.`);
    }
    value = await readFile(file, "utf8").catch(() => {
      throw new UsageError(`Cannot read ${values["value-file"]}.`);
    });
  }
  if (value === undefined) throw new UsageError(usage);
  const sources = [
    typeof values.url === "string" && { kind: "http", url: values.url },
    typeof values.file === "string" && { kind: "file", path: values.file },
    typeof values.git === "string" && {
      kind: "git",
      repo: values.git,
      path: typeof values.path === "string" ? values.path : "",
      ...(typeof values.ref === "string" ? { ref: values.ref } : {}),
    },
    values.attested === true && { kind: "attested" },
  ].filter(Boolean);
  if (sources.length !== 1) throw new UsageError(usage);
  for (const flag of ["as", "attest-ref", "said"] as const) {
    // A label typed here is only ever the name of the person vouching: it is never credited on a
    // change checked against a source.
    if (values[flag] !== undefined && values.attested !== true) {
      throw new UsageError(`--${flag} goes with --attested.`);
    }
  }
  if ((values.path !== undefined || values.ref !== undefined) && values.git === undefined) {
    throw new UsageError("--path and --ref go with --git.");
  }
  const store = storeOf(values);
  const result = await withEngine(values, io, (engine) =>
    engine.submit({
      value,
      source: sources[0],
      ...(store !== undefined ? { store } : {}),
      ...(typeof values.target === "string" ? { target: values.target } : {}),
      ...(typeof values.gap === "string" ? { gapId: values.gap } : {}),
      ...(typeof values.title === "string" ? { title: values.title } : {}),
      ...(typeof values.extract === "string" ? { extract: json(values.extract, "--extract") } : {}),
      ...(typeof values.expires === "string" ? { attestExpires: values.expires } : {}),
      ...(typeof values["attest-ref"] === "string" ? { ref: values["attest-ref"] } : {}),
      ...(typeof values.said === "string" ? { said: values.said } : {}),
      ...(typeof values.as === "string" ? { contributor: values.as } : {}),
      ...(typeof values.deadline === "string"
        ? { deadlineMs: positiveInt(values.deadline, "--deadline") }
        : {}),
    }),
  );
  print(io, values, result, () => renderSubmit(result));
  return submitExit(result);
}
