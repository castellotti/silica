// OKF reserved files (`index.md`, `log.md`): never concepts, only checked for structure.

import { isDate, isPlainObject, type MdBlocks, scanMarkdown } from "@castellotti/core";
import type { IssueList } from "./issues.ts";
import { parseYaml } from "./yaml.ts";

export const RESERVED_FILES: ReadonlySet<string> = new Set(["index.md", "log.md"]);

/** Checks a reserved file against OKF §8 (index) or §9 (log). */
export function checkReserved(file: string, text: string, issues: IssueList): void {
  const blocks = scanMarkdown(text);
  const name = file.split("/").at(-1);
  if (name === "index.md") checkIndex(file, blocks, issues);
  else checkLog(file, blocks, issues);
}

/** Index files have no frontmatter, except `okf_version` in the bundle-root index (OKF §8, §12). */
function checkIndex(file: string, blocks: MdBlocks, issues: IssueList): void {
  if (blocks.start === 0) return;
  if (file !== "index.md") {
    issues.error("okf-index", file, "an index file below the bundle root has no frontmatter");
    return;
  }
  const parsed = parseYaml(blocks.lines.slice(1, blocks.start - 1).join("\n"));
  if (!parsed.ok) {
    issues.error("okf-index", file, `frontmatter is not valid YAML: ${parsed.message}`);
    return;
  }
  const v = parsed.value;
  if (v !== null && !isPlainObject(v)) {
    issues.error("okf-index", file, "frontmatter must be a YAML mapping");
    return;
  }
  for (const key of v === null ? [] : Object.keys(v)) {
    if (key !== "okf_version") {
      issues.error(
        "okf-index",
        file,
        "the root index file's frontmatter may hold only 'okf_version'",
        key,
      );
    }
  }
}

/**
 * Log files: date headings use `YYYY-MM-DD` (OKF §9). The date headings are the second-level
 * headings. Frontmatter is not part of the format; it is tolerated and reported as a warning.
 */
function checkLog(file: string, blocks: MdBlocks, issues: IssueList): void {
  if (blocks.start > 0) {
    issues.warn("okf-log", file, "a log file has no frontmatter in OKF; it is ignored");
  }
  for (const h of blocks.headings) {
    if (h.level === 2 && !isDate(h.text)) {
      issues.error(
        "okf-log",
        file,
        `date heading '${h.text}' must be an ISO 8601 date (YYYY-MM-DD)`,
        `line ${h.line + 1}`,
      );
    }
  }
}
