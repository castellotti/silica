// The `teach` command: what a person knows, recorded as their word (an attested submission) in the
// concept it is about, or as a new note in the folder the store's `teach` policy names.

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
import { renderSubmit } from "./submit.ts";

const USAGE =
  'Usage: silica teach "<statement>" --as <label> (--about <concept|fact-key> [--title <text>] | --title <text>) [--ref <ref>] [--said <words>] [--expires <YYYY-MM-DD>] [--tags a,b] [--store <id>] [--deadline <ms>].';

export async function teachCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    about: { type: "string" },
    title: { type: "string" },
    ref: { type: "string" },
    said: { type: "string" },
    expires: { type: "string" },
    tags: { type: "string" },
    as: { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const [statement, ...extra] = positionals;
  if (statement === undefined || extra.length > 0 || statement.trim() === "") {
    throw new UsageError(USAGE);
  }
  // The person vouching is named, always: a statement nobody stands behind is not taught.
  if (typeof values.as !== "string") throw new UsageError(`--as names who said it. ${USAGE}`);
  if (values.about === undefined && values.title === undefined) {
    throw new UsageError(`Give --about for a concept or fact, or --title for a new note. ${USAGE}`);
  }
  const tags =
    typeof values.tags === "string"
      ? values.tags
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t !== "")
      : [];
  const store = storeOf(values);
  const result = await withEngine(values, io, (engine) =>
    engine.submit({
      value: statement,
      source: { kind: "attested" },
      contributor: values.as as string,
      ...(store !== undefined ? { store } : {}),
      ...(typeof values.about === "string" ? { target: values.about } : {}),
      ...(typeof values.title === "string" ? { title: values.title } : {}),
      ...(typeof values.ref === "string" ? { ref: values.ref } : {}),
      ...(typeof values.said === "string" ? { said: values.said } : {}),
      ...(typeof values.expires === "string" ? { attestExpires: values.expires } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(typeof values.deadline === "string"
        ? { deadlineMs: positiveInt(values.deadline, "--deadline") }
        : {}),
    }),
  );
  print(io, values, result, () => renderTeach(result));
  return result.outcome === "accepted" || result.outcome === "no-change" ? EXIT.ok : EXIT.failed;
}

/** The submit rendering, led by the concept the statement went to. */
function renderTeach(r: Parameters<typeof renderSubmit>[0]): string {
  const concept = r.key?.slice(0, r.key.indexOf("#"));
  const where = concept !== undefined && r.outcome !== "rejected" ? `Concept: ${concept}\n` : "";
  return `${where}${renderSubmit(r)}`;
}
