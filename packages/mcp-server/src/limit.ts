// Keeps a tool result within a size, and says so when something was left out.

/** What to keep when the answer is too long: the last entries of these lists go first. */
export interface Limit {
  /** The most characters of the serialised result. */
  max: number;
  /** List fields, the one whose tail is dropped first at the front. */
  lists: readonly string[];
}

export const DEFAULT_MAX_OUTPUT = 32_000;
/** Below this the result cannot hold its own notes. */
export const MIN_MAX_OUTPUT = 2_000;

export function serialise(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Returns the result, and its serialisation, within `limit.max` characters. Entries are dropped
 * from the end of each list in turn (the best come first), then the summary is cut; what was left
 * out is counted in `truncated`.
 */
export function fit<T extends object>(output: T, limit: Limit): { output: T; text: string } {
  let text = serialise(output);
  if (text.length <= limit.max) return { output, text };
  const copy: Record<string, unknown> = { ...(output as Record<string, unknown>) };
  const omitted: Record<string, number> = {};
  const note = () => ({
    note: "The answer was too long and was cut. What is left is the most relevant part; ask for fewer results or a narrower query for the rest.",
    omitted: { ...omitted },
  });
  const render = () => {
    copy.truncated = note();
    text = serialise(copy);
    return text.length <= limit.max;
  };
  for (const field of limit.lists) {
    const list = copy[field];
    if (!Array.isArray(list)) continue;
    const kept = [...list];
    while (kept.length > 0) {
      kept.pop();
      omitted[field] = list.length - kept.length;
      copy[field] = [...kept];
      if (render()) return { output: copy as T, text };
    }
  }
  // Fields outside the lists: a change's steps carry whole files, and the notes can be long.
  const su = copy.storeUpdate as Record<string, unknown> | undefined;
  if (su && typeof su === "object" && su.recipe !== undefined) {
    const { recipe: _steps, ...rest } = su;
    copy.storeUpdate = { ...rest, detail: "The steps were left out because they were too long." };
    omitted.recipe = 1;
    if (render()) return { output: copy as T, text };
  }
  const claim = copy.claim as Record<string, unknown> | undefined;
  if (claim && typeof claim === "object" && Array.isArray(claim.missingTerms)) {
    omitted.missingTerms = claim.missingTerms.length;
    copy.claim = { ...claim, missingTerms: [] };
    if (render()) return { output: copy as T, text };
  }
  for (const [name, v] of Object.entries(copy)) {
    if (name !== "summary" && typeof v === "string" && v.length > 300) {
      copy[name] = `${v.slice(0, 300)}…`;
      omitted[name] = v.length - 300;
    }
  }
  if (render()) return { output: copy as T, text };
  const summary = copy.summary;
  if (typeof summary === "string") {
    // Cut the summary by what is over, plus room for the ellipsis.
    const over = text.length - limit.max;
    let keep = Math.max(0, summary.length - over - 64);
    while (keep >= 0) {
      copy.summary = `${summary.slice(0, keep)}…`;
      omitted.summary = summary.length - keep;
      if (render()) return { output: copy as T, text };
      keep -= Math.max(64, Math.ceil(over / 4));
    }
  }
  // Nothing more can be cut: give the smallest honest answer.
  copy.summary = "…";
  render();
  return { output: copy as T, text };
}
