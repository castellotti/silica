// Structured logs of what the service does. A log line says what happened and how long it took,
// never what was asked or by whom: every record goes through the privacy validator first, and one
// it rejects is replaced by a line that says so.

import { checkRecordPrivacy } from "@castellotti/core";

/** What a log line may say. Day, not time: the privacy rules forbid timestamps finer than a day. */
export interface LogRecord {
  event: "tool" | "http" | "start" | "stop";
  /** The tool, or the route. */
  name?: string;
  /** `ok`, `error`, `deadline`, or the HTTP status. */
  outcome?: string;
  ms?: number;
}

export type Logger = (record: LogRecord) => void;

/** A logger that writes one JSON line per record to `sink` (stderr, a file). */
export function jsonLogger(
  sink: (line: string) => void,
  now: () => Date = () => new Date(),
): Logger {
  return (record) => {
    const entry = { day: now().toISOString().slice(0, 10), ...record };
    // Attribution `none` is the strictest rule set: a log never carries a contributor.
    const violations = checkRecordPrivacy(entry, "log", { attribution: "none" });
    try {
      sink(
        JSON.stringify(violations.length > 0 ? { day: entry.day, event: "log-suppressed" } : entry),
      );
    } catch {
      // A log that cannot be written must not fail the call.
    }
  };
}
