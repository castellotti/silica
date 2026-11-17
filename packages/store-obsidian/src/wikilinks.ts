// Wikilinks as the plain text a fact is read as. A vault writes `[[Target|Alias]]`; the words a
// reader sees are the alias (or the target), and those are what a claim is checked against.

/** `[[target#anchor|alias]]`, also as an embed (`![[...]]`). */
const LINK = /!?\[\[([^\][|#]*)(#[^\][|]*)?(?:\|([^\]]*))?\]\]/g;

function visibleText(
  _match: string,
  target: string,
  anchor: string | undefined,
  alias: string | undefined,
): string {
  const named = alias?.trim();
  if (named) return named;
  const name = target.trim().split("/").at(-1) ?? "";
  return name !== "" ? name : (anchor?.slice(1).trim() ?? "");
}

/**
 * The text with every wikilink replaced by what a reader sees: the alias, else the note name (the
 * last segment of a path), else the heading of an in-note link. Links inside fenced code and
 * inline code are left as they are.
 */
export function flattenWikilinks(text: string): string {
  if (!text.includes("[[")) return text;
  let fence: string | undefined;
  return text
    .split(/(\r\n?|\n)/)
    .map((line, i) => {
      if (i % 2 === 1) return line; // a line ending
      const open = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== undefined) {
        const closes = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
        if (closes !== undefined && closes[0] === fence[0] && closes.length >= fence.length) {
          fence = undefined;
        }
        return line;
      }
      if (open !== undefined) {
        fence = open;
        return line;
      }
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, j) => (j % 2 === 1 ? part : part.replace(LINK, visibleText)))
        .join("");
    })
    .join("");
}
