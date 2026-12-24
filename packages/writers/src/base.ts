// How an edit meets the file on the base branch.

const BOM = "\uFEFF";

/**
 * The text to write over `current`, the file as it is on the base (`null`: absent): the edit's
 * `next` when the edit was made on that file, else `undefined`. A reader that decodes UTF-8 drops a
 * leading byte order mark, so a file that has one still matches the copy read without it, and
 * keeps its mark.
 */
export function onBase(
  current: string | null,
  previous: string | null,
  next: string,
): string | undefined {
  if (current === previous) return next;
  if (current === null || previous === null) return undefined;
  if (current.startsWith(BOM) && !previous.startsWith(BOM) && current.slice(1) === previous) {
    return next.startsWith(BOM) ? next : BOM + next;
  }
  return undefined;
}
