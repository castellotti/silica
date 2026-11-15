/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/scanners";

export { DEFAULT_MARKDOWN_OPTIONS, type MarkdownOptions, markdownScanner } from "./markdown.ts";
export { IdPool, slugOf } from "./slug.ts";
export type { ProposedFact, Scanner, ScanResult, Skipped } from "./types.ts";
