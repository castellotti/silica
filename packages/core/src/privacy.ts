// The privacy validator: a pure, fail-closed check applied to every state record, change set,
// commit message, PR body and log line before it is written. Any violation aborts the operation.

import type { Attribution } from "./config.ts";
import { isDatetime, join } from "./validate/kit.ts";

/** Structured records Silica persists or emits. */
export type RecordKind = "gap" | "counter" | "cache" | "ledger" | "change" | "log";

/** Free text Silica writes to a forge or a log. */
export type TextKind = "commit-message" | "pr-body" | "log-line";

export interface PrivacyOptions {
  attribution: Attribution;
}

export type PrivacyRule =
  | "forbidden-key"
  | "contributor"
  | "sub-day-timestamp"
  | "email"
  | "ip-address"
  | "forbidden-label"
  | "identity-trailer";

export interface PrivacyViolation {
  /** Key path in a record, or `line N` in text. */
  where: string;
  rule: PrivacyRule;
  message: string;
}

export class PrivacyError extends Error {
  readonly violations: PrivacyViolation[];

  constructor(subject: string, violations: PrivacyViolation[]) {
    const first = violations[0];
    super(
      `Privacy check failed for ${subject}: ${violations.length} violation(s)` +
        (first ? `; first: ${first.where}: ${first.message}` : ""),
    );
    this.name = "PrivacyError";
    this.violations = violations;
  }
}

// Key segments that identify a person or carry what they asked. Matched per camelCase /
// snake_case / kebab-case segment, case-insensitively, and against the whole joined key.
const FORBIDDEN_SEGMENTS = new Set([
  "question",
  "questions",
  "query",
  "queries",
  "prompt",
  "prompts",
  "user",
  "users",
  "username",
  "email",
  "emails",
  "mail",
  "ip",
  "ips",
  "ipaddress",
  "session",
  "sessions",
  "cookie",
  "cookies",
  "login",
  "phone",
  "author",
  "identity",
  "useragent",
]);

const CONTRIBUTOR_SEGMENTS = new Set(["contributor", "contributors", "contributedby"]);

function keySegments(key: string): string[] {
  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((s) => s !== "")
    .map((s) => s.toLowerCase());
  return [...parts, parts.join("")];
}

/** Record kinds whose string values are scanned for addresses (they never hold source text). */
const SCANNED_KINDS: ReadonlySet<RecordKind> = new Set(["gap", "counter", "ledger", "log"]);

/** Record kinds that may only hold dates, never times. */
const DATE_ONLY_KINDS: ReadonlySet<RecordKind> = new Set(["gap", "counter"]);

const TIME_KEY = /(time|timestamp|epoch|At|Ms)$/;

export function checkRecordPrivacy(
  record: unknown,
  kind: RecordKind,
  opts: PrivacyOptions,
): PrivacyViolation[] {
  const out: PrivacyViolation[] = [];
  const seen = new Set<object>();

  const visit = (value: unknown, path: string, key: string | undefined): void => {
    if (value instanceof Date) {
      if (DATE_ONLY_KINDS.has(kind)) {
        out.push({
          where: path,
          rule: "sub-day-timestamp",
          message: `${kind} records may hold dates only`,
        });
      }
      return;
    }
    if (typeof value === "string") {
      if (
        DATE_ONLY_KINDS.has(kind) &&
        (isDatetime(value) || /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value))
      ) {
        out.push({
          where: path,
          rule: "sub-day-timestamp",
          message: `${kind} records may hold dates only`,
        });
      }
      if (SCANNED_KINDS.has(kind)) out.push(...addressViolations(value, path));
      return;
    }
    if (typeof value === "number") {
      if (DATE_ONLY_KINDS.has(kind) && key !== undefined && TIME_KEY.test(key)) {
        out.push({
          where: path,
          rule: "sub-day-timestamp",
          message: `${kind} records may hold dates only`,
        });
      }
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        visit(v, join(path, i), undefined);
      });
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      const p = join(path, k);
      const segments = keySegments(k);
      if (segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) {
        out.push({
          where: p,
          rule: "forbidden-key",
          message: `key ${JSON.stringify(k)} is not allowed`,
        });
      } else if (opts.attribution === "none" && segments.some((s) => CONTRIBUTOR_SEGMENTS.has(s))) {
        if (v !== undefined && v !== null && v !== "") {
          out.push({
            where: p,
            rule: "contributor",
            message: "contributor labels are not recorded when attribution is none",
          });
        }
      }
      visit(v, p, k);
    }
  };

  visit(record, "", undefined);
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?![\\w]|\\.\\d)`, "g");
const IPV6_CANDIDATE = /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:])/g;

function isIPv6(s: string): boolean {
  if (!/[0-9A-Fa-f]/.test(s)) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = (h: string): string[] => (h === "" ? [] : h.split(":"));
  const parts = halves.flatMap(groups);
  if (!parts.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g))) return false;
  return halves.length === 2 ? parts.length < 8 : parts.length === 8;
}

function addressViolations(text: string, where: string): PrivacyViolation[] {
  const out: PrivacyViolation[] = [];
  if (text.match(EMAIL)) out.push({ where, rule: "email", message: "contains an email address" });
  if (text.match(IPV4) || (text.match(IPV6_CANDIDATE) ?? []).some(isIPv6)) {
    out.push({ where, rule: "ip-address", message: "contains an IP address" });
  }
  return out;
}

const FORBIDDEN_LABEL =
  /(?<![\w-])(questions?|query|queries|prompts?|users?|username|e-?mail|ip|sessions?|session[-_]?id|user[-_]?agent)\s*[:=]/i;
const IDENTITY_TRAILER =
  /^\s*(contributed-by|co-authored-by|signed-off-by|reported-by|reviewed-by|acked-by|requested-by)\s*:/i;

/** Checks free text (commit messages, PR bodies, log lines). */
export function checkTextPrivacy(
  text: string,
  _kind: TextKind,
  opts: PrivacyOptions,
): PrivacyViolation[] {
  const out: PrivacyViolation[] = [];
  text.split(/\r\n|\r|\n/).forEach((line, i) => {
    const where = `line ${i + 1}`;
    out.push(...addressViolations(line, where));
    const label = FORBIDDEN_LABEL.exec(line);
    if (label) {
      out.push({
        where,
        rule: "forbidden-label",
        message: `contains a ${JSON.stringify(label[1])} label`,
      });
    }
    if (opts.attribution === "none" && IDENTITY_TRAILER.test(line)) {
      out.push({
        where,
        rule: "identity-trailer",
        message: "identity trailers are not written when attribution is none",
      });
    }
  });
  return out;
}

/** Throws {@link PrivacyError} if the record violates any rule. */
export function assertRecordPrivate(record: unknown, kind: RecordKind, opts: PrivacyOptions): void {
  const violations = checkRecordPrivacy(record, kind, opts);
  if (violations.length > 0) throw new PrivacyError(`${kind} record`, violations);
}

/** Throws {@link PrivacyError} if the text violates any rule. */
export function assertTextPrivate(text: string, kind: TextKind, opts: PrivacyOptions): void {
  const violations = checkTextPrivacy(text, kind, opts);
  if (violations.length > 0) throw new PrivacyError(kind, violations);
}
