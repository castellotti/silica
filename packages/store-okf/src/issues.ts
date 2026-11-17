// Problems found while reading a bundle. Reading is tolerant: an issue never stops the rest of
// the bundle from being served. `checkStore` reports them.

export type Severity = "error" | "warning";

/** Rule identifiers. `okf-*` rules come from OKF v0.2 conformance (§11); the rest are Silica's. */
export type IssueRule =
  | "okf-frontmatter"
  | "okf-type"
  | "okf-index"
  | "okf-log"
  | "okf-timestamp"
  | "okf-source"
  | "file"
  | "concept-id"
  | "store-config"
  | "x-silica"
  | "fact-source"
  | "fact-locus"
  | "fact-extract"
  | "fact-pin"
  | "duplicate-heading"
  | "directory-entry"
  | "sidecar"
  | "vault-note";

export interface StoreIssue {
  severity: Severity;
  rule: IssueRule;
  /** Bundle-relative file path, `/`-separated; empty for the bundle as a whole. */
  file: string;
  /** Location inside the file, e.g. `x-silica.facts[0].source`. */
  path?: string;
  message: string;
}

/** Collects issues for one file. */
export class IssueList {
  readonly issues: StoreIssue[] = [];

  add(severity: Severity, rule: IssueRule, file: string, message: string, path?: string): void {
    const issue: StoreIssue = { severity, rule, file, message };
    if (path !== undefined && path !== "") issue.path = path;
    this.issues.push(issue);
  }

  error(rule: IssueRule, file: string, message: string, path?: string): void {
    this.add("error", rule, file, message, path);
  }

  warn(rule: IssueRule, file: string, message: string, path?: string): void {
    this.add("warning", rule, file, message, path);
  }
}
