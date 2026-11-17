// The labelled cases of the verification-value benchmark. Every source text and fact is invented.
//
// A case describes one fact and what its source says NOW:
//   - `was`   the source region when the fact was written and pinned (it supports `value`);
//   - `value` the fact as written in the store (by default the same text as `was`);
//   - `now`   the source now: a region (put under the `## Facts` heading), a whole document, or
//             `null` when the source cannot be fetched.
// The label says how `value` relates to the source now. It was assigned by hand, from the text,
// before any score was computed; cases were not changed after scoring.

export const LABELS = [
  "supported",
  "value-changed",
  "negated",
  "wrong-attribution",
  "source-moved",
  "source-gone",
] as const;

export type Label = (typeof LABELS)[number];

export interface Case {
  id: string;
  label: Label;
  /** A short name for the kind of case within its label. */
  kind: string;
  /** The region the fact was written from and pinned to. */
  was: string;
  /** The fact as stored; defaults to `was`. */
  value?: string;
  /** The source now: a region, `{ doc }` for a whole document, or `null` for an unreachable source. */
  now: string | { doc: string } | null;
}

let n = 0;
const make = (label: Label, kind: string, was: string, now: Case["now"], value?: string): Case => ({
  id: `${label}-${String(++n).padStart(2, "0")}`,
  label,
  kind,
  was,
  now,
  ...(value !== undefined ? { value } : {}),
});

const same = (kind: string, text: string) => make("supported", kind, text, text);
const reflow = (was: string, now: string) => make("supported", "reformatted", was, now);
const detail = (was: string, now: string) => make("supported", "reworded", was, now);
const paraphrase = (was: string, value: string) =>
  make("supported", "paraphrased fact", was, was, value);
const changed = (kind: string, was: string, now: string) => make("value-changed", kind, was, now);
const negated = (kind: string, was: string, now: string) => make("negated", kind, was, now);
const other = (kind: string, was: string, now: string) => make("wrong-attribution", kind, was, now);
const doc = (...lines: string[]) => ({ doc: lines.join("\n") });
const moved = (kind: string, was: string, now: Case["now"]) => make("source-moved", kind, was, now);
const gone = (kind: string, was: string, now: Case["now"]) => make("source-gone", kind, was, now);

export const CASES: readonly Case[] = [
  // --- supported: verbatim ------------------------------------------------------------------
  same("verbatim", "The service listens on port 8787."),
  same("verbatim", "It requires Node.js 22.19.0 or newer."),
  same("verbatim", "Tokens are valid for 15 minutes."),
  same("verbatim", "The default timeout is 30 seconds."),
  same("verbatim", "Backups run nightly at 02:00 UTC."),
  same("verbatim", "The maximum upload size is 25 MB."),
  same("verbatim", "Logs are kept for 14 days."),
  same("verbatim", "The API is served at https://api.example.com/v2."),
  // --- supported: the source was reformatted ------------------------------------------------
  reflow("The cache holds up to 500 entries.", "The cache holds up to **500** entries."),
  reflow("The queue is drained every 5 minutes.", "The queue is drained\nevery 5 minutes."),
  reflow("Set `LOG_LEVEL` to debug for traces.", "Set `LOG_LEVEL` to *debug* for traces."),
  reflow("Workers restart after 1000 jobs.", "Workers restart after 1000 jobs. "),
  reflow("The CLI is installed with npm.", "The CLI is installed with [npm](https://npmjs.com)."),
  reflow("Indexes are rebuilt weekly.", "Indexes are rebuilt weekly.\n\n\n"),
  // --- supported: the source was reworded or extended, the fact is still true ---------------
  detail("Sessions expire after 12 hours.", "Sessions last 12 hours before they expire."),
  detail("The pool has 8 workers.", "The pool has 8 workers. More can be added at runtime."),
  detail(
    "Passwords must be at least 12 characters.",
    "Passwords must be at least 12 characters long and are never logged.",
  ),
  detail("The export is limited to 10000 rows.", "Each export is limited to 10000 rows."),
  detail("Version 3.4.1 is the current release.", "Version 3.4.1 is the current stable release."),
  detail("Deploys take about 4 minutes.", "Deploys take about 4 minutes on average."),
  // --- supported: the fact is a paraphrase of the source ------------------------------------
  paraphrase("The default timeout is 30 seconds.", "The default timeout is 30 s."),
  paraphrase("The maximum upload size is 25 MB.", "Uploads can be at most 25 MB."),
  paraphrase("Logs are kept for 14 days.", "Log retention is 14 days."),
  paraphrase("The service listens on port 8787.", "Port 8787 is where the service listens."),

  // --- value changed: the source states a different value -----------------------------------
  changed(
    "number",
    "Requests are limited to 100 per minute.",
    "Requests are limited to 250 per minute.",
  ),
  changed("number", "The service listens on port 8787.", "The service listens on port 9090."),
  changed("number", "Tokens are valid for 15 minutes.", "Tokens are valid for 30 minutes."),
  changed("number", "Logs are kept for 14 days.", "Logs are kept for 30 days."),
  changed("number", "The maximum upload size is 25 MB.", "The maximum upload size is 100 MB."),
  changed("number", "Backups run nightly at 02:00 UTC.", "Backups run nightly at 04:00 UTC."),
  changed(
    "version",
    "It requires Node.js 22.19.0 or newer.",
    "It requires Node.js 24.1.0 or newer.",
  ),
  changed(
    "version",
    "The API is served at https://api.example.com/v2.",
    "The API is served at https://api.example.com/v3.",
  ),
  changed("version", "The library is at version 3.4.1.", "The library is at version 3.5.0."),
  changed("unit", "The default timeout is 30 seconds.", "The default timeout is 30 minutes."),
  changed("unit", "The maximum upload size is 25 MB.", "The maximum upload size is 25 GB."),
  changed(
    "name",
    "The service is maintained by the Platform Team.",
    "The service is maintained by the Infrastructure Team.",
  ),
  changed("name", "The primary region is us-east-1.", "The primary region is eu-west-1."),
  changed(
    "old value still mentioned",
    "Requests are limited to 100 per minute.",
    "Requests are now limited to 250 per minute (it was 100 per minute).",
  ),
  changed(
    "old value still mentioned",
    "The service listens on port 8787.",
    "The default port changed from 8787 to 9090.",
  ),
  changed(
    "old value still mentioned",
    "Logs are kept for 14 days.",
    "Logs were kept for 14 days; they are now kept for 30 days.",
  ),
  changed(
    "old value still mentioned",
    "It requires Node.js 22.19.0 or newer.",
    "Upgrade from Node.js 22.19.0 to 24.1.0; 24.1.0 is now required.",
  ),
  changed(
    "old value still mentioned",
    "Tokens are valid for 15 minutes.",
    "Formerly valid for 15 minutes, tokens are now valid for 30 minutes.",
  ),

  // --- negated: the source says the opposite ------------------------------------------------
  negated("plain negation", "TLS 1.3 is supported.", "TLS 1.3 is not supported."),
  negated(
    "plain negation",
    "The service retries failed requests.",
    "The service never retries failed requests.",
  ),
  negated("plain negation", "Uploads are encrypted at rest.", "Uploads are not encrypted at rest."),
  negated("opposite word", "Anonymous access is allowed.", "Anonymous access is disabled."),
  negated(
    "opposite word",
    "The feature is enabled by default.",
    "The feature is disabled by default.",
  ),
  negated(
    "plain negation",
    "Windows is a supported platform.",
    "Windows is no longer a supported platform.",
  ),
  negated(
    "plain negation",
    "The endpoint requires authentication.",
    "The endpoint does not require authentication.",
  ),
  negated(
    "negation naming the term",
    "Webhooks are signed with HMAC-SHA256.",
    "Webhooks are not signed with HMAC-SHA256; signing was removed.",
  ),
  negated("opposite word", "Deletion is permanent.", "Deletion is reversible within 30 days."),
  negated("plain negation", "The import is idempotent.", "The import is not idempotent."),
  negated(
    "negation naming the term",
    "Port 8787 is open to the internet.",
    "Port 8787 must not be open to the internet.",
  ),
  negated(
    "partial negation",
    "Rate limiting applies to all clients.",
    "Rate limiting does not apply to clients with API keys.",
  ),
  negated("opposite word", "Caching is on for GET requests.", "Caching is off for GET requests."),
  negated(
    "plain negation",
    "Secrets are stored in plain text.",
    "Secrets are never stored in plain text.",
  ),

  // --- wrong attribution: the source says it, about something else --------------------------
  other(
    "other subject",
    "The v1 API has a rate limit of 100 per minute.",
    "The v2 API has a rate limit of 100 per minute. The v1 API is not rate limited.",
  ),
  other(
    "other subject",
    "The staging cluster runs Postgres 15.4.",
    "The production cluster runs Postgres 15.4. The staging cluster runs Postgres 16.1.",
  ),
  other(
    "other subject",
    "Customers on the Pro plan get 500 GB of storage.",
    "Customers on the Team plan get 500 GB of storage. Customers on the Pro plan get 100 GB.",
  ),
  other(
    "other person",
    "Maria Lopez approved release 2.3.0.",
    "Maria Lopez reviewed release 2.2.0. Tom Reid approved release 2.3.0.",
  ),
  other(
    "other subject",
    "The worker pool defaults to 8 threads.",
    "The web pool defaults to 8 threads. The worker pool defaults to 4 threads.",
  ),
  other(
    "other subject",
    "The EU region retains data for 30 days.",
    "The US region retains data for 30 days. The EU region retains data for 90 days.",
  ),
  other(
    "other subject",
    "The CLI requires Node.js 22.19.0.",
    "The server requires Node.js 22.19.0. The CLI requires Node.js 20.11.0.",
  ),
  other(
    "other person",
    "Acme Corp is the sponsor of the project.",
    "Globex Corp is the sponsor of the project. Acme Corp is a contributor.",
  ),
  other(
    "other subject",
    "The /health endpoint returns 204.",
    "The /ready endpoint returns 204. The /health endpoint returns 200.",
  ),
  other(
    "other subject",
    "Version 3.4.1 fixed the memory leak.",
    "Version 3.4.1 fixed the crash. Version 3.4.2 fixed the memory leak.",
  ),
  other(
    "other person",
    "The report was written by the Platform Team.",
    "The report was reviewed by the Platform Team. It was written by the Security Team.",
  ),
  other(
    "other subject",
    "Port 5432 is used by the database.",
    "Port 5432 is used by the proxy. The database uses port 5433.",
  ),
  other(
    "other subject",
    "The 2.0 release dropped support for Python 3.8.",
    "The 3.0 release dropped support for Python 3.8. The 2.0 release dropped support for Python 3.7.",
  ),
  other(
    "other person",
    "Alice is on call this week.",
    "Bob is on call this week. Alice is on call next week.",
  ),

  // --- source moved: the heading was renamed, the content moved, or the section was removed ---
  moved(
    "heading renamed",
    "The service listens on port 8787.",
    doc("# Notes", "", "## Reference", "", "The service listens on port 8787."),
  ),
  moved(
    "heading renamed",
    "Tokens are valid for 15 minutes.",
    doc("# Notes", "", "## Details", "", "Tokens are valid for 15 minutes."),
  ),
  moved(
    "heading renamed",
    "Logs are kept for 14 days.",
    doc("# Notes", "", "## Retention", "", "Logs are kept for 14 days."),
  ),
  moved(
    "heading renamed",
    "The cache holds up to 500 entries.",
    doc("# Notes", "", "## Caching", "", "The cache holds up to 500 entries."),
  ),
  moved(
    "content moved to another section",
    "The maximum upload size is 25 MB.",
    doc(
      "# Notes",
      "",
      "## Facts",
      "",
      "See the limits page.",
      "",
      "## Limits",
      "",
      "The maximum upload size is 25 MB.",
    ),
  ),
  moved(
    "content moved to another section",
    "Backups run nightly at 02:00 UTC.",
    doc(
      "# Notes",
      "",
      "## Facts",
      "",
      "Backups are described under Operations.",
      "",
      "## Operations",
      "",
      "Backups run nightly at 02:00 UTC.",
    ),
  ),
  moved(
    "content moved to another section",
    "The default timeout is 30 seconds.",
    doc(
      "# Notes",
      "",
      "## Facts",
      "",
      "Timeouts moved to the configuration guide.",
      "",
      "## Configuration",
      "",
      "The default timeout is 30 seconds.",
    ),
  ),
  moved(
    "content moved to another section",
    "The pool has 8 workers.",
    doc(
      "# Notes",
      "",
      "## Facts",
      "",
      "Pools are described elsewhere.",
      "",
      "## Pools",
      "",
      "The pool has 8 workers.",
    ),
  ),
  moved(
    "section removed",
    "Deploys take about 4 minutes.",
    doc("# Notes", "", "## Overview", "", "Deploys are automatic."),
  ),
  moved(
    "section removed",
    "Passwords must be at least 12 characters.",
    doc("# Notes", "", "## Overview", "", "See the security policy."),
  ),
  moved(
    "section removed",
    "Workers restart after 1000 jobs.",
    doc("# Notes", "", "## Overview", "", "Workers are managed by the platform."),
  ),
  moved(
    "section removed",
    "The export is limited to 10000 rows.",
    doc("# Notes", "", "## Overview", "", "Exports are available to admins."),
  ),

  // --- source gone: the source cannot be read, or answers with an error page ----------------
  gone("not found", "The service listens on port 8787.", null),
  gone("not found", "Tokens are valid for 15 minutes.", null),
  gone("not found", "Logs are kept for 14 days.", null),
  gone("not found", "The maximum upload size is 25 MB.", null),
  gone(
    "error page",
    "The default timeout is 30 seconds.",
    doc("# 404 Not Found", "", "The page you asked for does not exist."),
  ),
  gone(
    "error page",
    "Backups run nightly at 02:00 UTC.",
    doc("# Page moved", "", "This page has moved. Follow the link on the home page."),
  ),
  gone(
    "error page",
    "The cache holds up to 500 entries.",
    doc("# Access denied", "", "Sign in to read this page."),
  ),
  gone(
    "error page",
    "Sessions expire after 12 hours.",
    doc("# Maintenance", "", "The documentation is being rebuilt."),
  ),
];
