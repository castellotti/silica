// The privacy validator: a pure, fail-closed check applied to every state record, change set,
// commit message, PR body and log line before it is written. Any violation aborts the operation.

import type { Attribution } from "./config.ts";
import { isPlainObject, join } from "./validate/kit.ts";

/** Structured records Silica persists or emits. */
export type RecordKind = "gap" | "counter" | "cache" | "ledger" | "change" | "log" | "upstream";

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
  | "identity-trailer"
  | "opaque-value";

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
  "ipv4",
  "ipv6",
  "ipaddr",
  "remoteaddr",
]);

const CONTRIBUTOR_SEGMENTS = new Set(["contributor", "contributors", "contributedby"]);

// Key segments that mark a number or string as a point in time.
const TIME_SEGMENTS = new Set([
  "time",
  "timestamp",
  "ts",
  "epoch",
  "at",
  "ms",
  "seen",
  "created",
  "updated",
  "date",
]);

/** Splits a key into lowercase camelCase / snake_case / kebab-case segments, plus the whole key. */
function keySegments(key: string): string[] {
  const parts = key
    .replace(/([A-Z]+)([A-Z][a-z]{2,})/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((s) => s !== "")
    .map((s) => s.toLowerCase());
  return [...parts, parts.join("")];
}

/**
 * Per-kind policy. `scanned`: all strings (keys and values) are scanned for addresses, not only
 * identity fields; false only where source text lives. `dateOnly`: may hold dates, never times.
 * Typed as a full record so a new kind cannot be added without deciding its policy.
 */
const POLICY: Readonly<Record<RecordKind, { scanned: boolean; dateOnly: boolean }>> = {
  gap: { scanned: true, dateOnly: true },
  counter: { scanned: true, dateOnly: true },
  cache: { scanned: false, dateOnly: false },
  ledger: { scanned: true, dateOnly: false },
  change: { scanned: false, dateOnly: false },
  log: { scanned: true, dateOnly: false },
  upstream: { scanned: true, dateOnly: false },
};

/** A time of day anywhere in a string (`10:30`, `2026-11-11T10:30`, `2026-11-11 10:30:00`). */
const TIME_OF_DAY = /\d{1,2}:\d{2}/;

export function checkRecordPrivacy(
  record: unknown,
  kind: RecordKind,
  opts: PrivacyOptions,
): PrivacyViolation[] {
  const out: PrivacyViolation[] = [];
  const seen = new Set<object>();
  const { dateOnly, scanned } = POLICY[kind];
  const subDay = (where: string): void => {
    out.push({ where, rule: "sub-day-timestamp", message: `${kind} records may hold dates only` });
  };

  const checkString = (text: string, where: string, identity: boolean): void => {
    if (dateOnly && TIME_OF_DAY.test(text)) subDay(where);
    // Identity fields are scanned in every kind; other strings only where no source text lives.
    if (scanned || identity) addressViolations(text, where, out);
  };

  // `timeKey`: the nearest enclosing object key names a time (array elements inherit it).
  const visit = (value: unknown, path: string, timeKey: boolean, identity: boolean): void => {
    if (typeof value === "string") {
      checkString(value, path, identity);
      return;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      if (dateOnly && timeKey) subDay(path);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (value instanceof Date) {
      if (dateOnly) subDay(path);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        visit(v, join(path, i), timeKey, identity);
      });
      return;
    }
    if (!isPlainObject(value)) {
      // Maps, Sets and class instances cannot be inspected reliably: fail closed.
      out.push({
        where: path,
        rule: "opaque-value",
        message: "only plain objects and lists can be checked",
      });
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      const p = join(path, k);
      const segments = keySegments(k);
      const isContributor = segments.some((s) => CONTRIBUTOR_SEGMENTS.has(s));
      checkString(k, p, false);
      if (segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) {
        out.push({
          where: p,
          rule: "forbidden-key",
          message: `key ${JSON.stringify(k)} is not allowed`,
        });
      } else if (
        opts.attribution === "none" &&
        isContributor &&
        v !== undefined &&
        v !== null &&
        v !== ""
      ) {
        out.push({
          where: p,
          rule: "contributor",
          message: "contributor labels are not recorded when attribution is none",
        });
      }
      visit(
        v,
        p,
        segments.some((s) => TIME_SEGMENTS.has(s)),
        identity || isContributor,
      );
    }
  };

  visit(record, "", false, false);
  return out;
}

// Local part, then a domain that starts with a letter (so `pkg@1.2.3` is not an address).
// No top-level domain is required, so `root@localhost` is caught. The lookbehind starts matching
// only at the beginning of a local-part run: same result, but linear rather than quadratic time.
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*/;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?![\\w]|\\.\\d)`);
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

/** Appends to `out` any email or IP address found in `text`. */
function addressViolations(text: string, where: string, out: PrivacyViolation[]): void {
  // The `includes` guards skip regexes that cannot match: each address form needs that character.
  if (text.includes("@") && EMAIL.test(text)) {
    out.push({ where, rule: "email", message: "contains an email address" });
  }
  const ip =
    (text.includes(".") && IPV4.test(text)) ||
    (text.includes(":") && (text.match(IPV6_CANDIDATE) ?? []).some(isIPv6));
  if (ip) out.push({ where, rule: "ip-address", message: "contains an IP address" });
}

const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = (c: number): boolean =>
  isLetter(c) || (c >= 48 && c <= 57) || c === 95 /* _ */ || c === 45; /* - */

/**
 * Names of `name:` / `name=` labels in a line: a run of letters, digits, `_` and `-` followed by
 * optional whitespace and `:` or `=`. The name starts at the run's first letter that does not
 * follow a letter (`1user:` names `user`). One pass, linear in the line length.
 */
function labelNames(line: string): string[] {
  const names: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (!isNameChar(line.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < line.length && isNameChar(line.charCodeAt(i))) i++;
    let j = i;
    while (j < line.length && /\s/.test(line.charAt(j))) j++;
    const after = line.charAt(j);
    if (after !== ":" && after !== "=") continue;
    for (let k = start; k < i; k++) {
      if (isLetter(line.charCodeAt(k)) && (k === start || !isLetter(line.charCodeAt(k - 1)))) {
        names.push(line.slice(k, i));
        break;
      }
    }
  }
  return names;
}
/** Any `Something-by:` trailer, e.g. Signed-off-by, Co-authored-by, Tested-by. */
const IDENTITY_TRAILER = /^\s*[A-Za-z]+(?:-[A-Za-z]+)*-by\s*:/i;

/** Checks free text (commit messages, PR bodies, log lines). */
export function checkTextPrivacy(
  text: string,
  _kind: TextKind,
  opts: PrivacyOptions,
): PrivacyViolation[] {
  const out: PrivacyViolation[] = [];
  text.split(/\r\n|\r|\n/).forEach((line, i) => {
    const where = `line ${i + 1}`;
    addressViolations(line, where, out);
    for (const name of labelNames(line)) {
      const segments = keySegments(name);
      if (segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) {
        out.push({
          where,
          rule: "forbidden-label",
          message: `contains a ${JSON.stringify(name)} label`,
        });
      } else if (opts.attribution === "none" && segments.some((s) => CONTRIBUTOR_SEGMENTS.has(s))) {
        out.push({
          where,
          rule: "contributor",
          message: "contributor labels are not written when attribution is none",
        });
      }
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
