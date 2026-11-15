// The term check: the checkable terms of a fact value must all occur in the source region.
// It shows that terms occur in the source, nothing more: negation, attribution and meaning are not
// checked.

export type TermKind =
  | "code" // inline code span
  | "url"
  | "path" // file path
  | "hostname"
  | "version"
  | "quantity" // number with a unit
  | "number"
  | "identifier" // contains _ - . or mixed case
  | "name"; // capitalised multi-word name

export interface Term {
  kind: TermKind;
  text: string;
  /** Code-like terms are matched case-sensitively; the rest ignore case. */
  caseSensitive: boolean;
}

export interface TermCheck {
  terms: Term[];
  found: string[];
  missing: string[];
  /**
   * True if part of the value was not examined: it was longer than MAX_TERM_INPUT, had more than
   * MAX_TERMS terms, or had runs without whitespace longer than MAX_TERM_LENGTH.
   */
  truncated: boolean;
}

/** Fact values longer than this are checked on their first part only. */
export const MAX_TERM_INPUT = 64 * 1024;
/** At most this many terms are checked per fact value. */
export const MAX_TERMS = 200;
/** Longer terms are dropped (a long code span is not a useful term). */
export const MAX_TERM_LENGTH = 256;

/** Wording for verdict details: what the term check shows and what it does not. */
export const TERM_CHECK_CAVEAT =
  "the terms occur in the source; negation, attribution and meaning were not checked";

const UNITS = [
  "ns",
  "µs",
  "us",
  "ms",
  "s",
  "sec",
  "secs",
  "second",
  "seconds",
  "min",
  "mins",
  "minute",
  "minutes",
  "h",
  "hr",
  "hrs",
  "hour",
  "hours",
  "d",
  "day",
  "days",
  "week",
  "weeks",
  "month",
  "months",
  "year",
  "years",
  "b",
  "bytes?",
  "kb",
  "mb",
  "gb",
  "tb",
  "pb",
  "kib",
  "mib",
  "gib",
  "tib",
  "k",
  "m",
  "g",
  "l",
  "%",
  "px",
  "em",
  "rem",
  "pt",
  "hz",
  "khz",
  "mhz",
  "ghz",
  "rps",
  "rpm",
  "qps",
  "ops",
  "x",
  "°c",
  "°f",
  "mm",
  "cm",
  "km",
  "kg",
  "cpus?",
  "cores?",
  "vcpus?",
  "threads?",
  "workers?",
  "replicas?",
  "requests?",
  "retries",
  "attempts?",
  "connections?",
  "users?",
  "nodes?",
  "pods?",
  "items?",
  "lines?",
  "chars?",
  "characters?",
  "tokens?",
].join("|");

// File extensions that make a dotted token a file name rather than a host name.
const FILE_EXTENSIONS = new Set(
  (
    "js mjs cjs ts mts cts jsx tsx json jsonc yaml yml toml ini cfg conf env md mdx txt csv " +
    "html htm css scss xml sh bash zsh ps1 py rb go rs java kt swift c h cc cpp hpp cs php lock " +
    "sql proto gradle tf hcl dockerfile log pem crt key pub svg png jpg gif pdf zip gz tgz"
  ).split(" "),
);

// Last labels that make a dotted token a host name; any other two-letter label counts as a country
// code. Anything else (`os.path`, `config.get`) is an identifier, matched case-sensitively.
const TLDS = new Set(
  (
    "com net org io dev app ai co edu gov mil int info biz cloud tech site online xyz me tv sh " +
    "run page local internal localhost test example arpa"
  ).split(" "),
);

// Leading capitalised words that start sentences, not names.
const NAME_STOP = new Set(
  (
    "A An The This That These Those It Its In On At For To From By With Of Or And If When Then " +
    "Use Run See Set Add Get Make Note Do Does Not No Yes All Each Every Some Any Our Your We You " +
    "They He She After Before While Once Also But So"
  ).split(" "),
);

/** Between the two ends of a range: `10-20`, `10 – 20`, `10—20`, `10 to 20`. */
const RANGE = "(?:[ \\t]?[-–—][ \\t]?|[ \\t]+to[ \\t]+)";

// Ordered: earlier kinds claim their text first, so a URL's host is not also a hostname term.
const PATTERNS: [TermKind, RegExp][] = [
  ["code", /`([^`\n]+)`/g],
  ["url", /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi],
  ["path", /(?:~|\.{1,2})?\/[\w@.+-]+(?:\/[\w@.+-]+)*\/?|\b[\w@.+-]+(?:\/[\w@.+-]+)+\/?/g],
  [
    "quantity",
    new RegExp(
      `(?<![\\w.-])-?\\d+(?:[.,]\\d+)*(?:${RANGE}\\d+(?:[.,]\\d+)*)?\\s?(?:${UNITS})(?![\\w°%])`,
      "giu",
    ),
  ],
  ["version", /\bv?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?\b/g],
  ["hostname", /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,63}\b/g],
  ["identifier", /(?<![\w$])(?:[A-Za-z_]|\$(?=[A-Za-z_]))[\w$]*(?:[.-][A-Za-z0-9_$]+)*/g],
  // Timestamps, dates, times and grouped numbers are whole terms, never split into pieces.
  [
    "number",
    new RegExp(
      String.raw`(?<![\w.-])(?:\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?|\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?(?:${RANGE}\d+(?:\.\d+)?)?)(?:[sS][tT]|[nN][dD]|[rR][dD]|[tT][hH])?(?![\w.-]*\w)`,
      "g",
    ),
  ],
  ["name", /\b[A-Z][\w'&]*(?:[ \t]+[A-Z][\w'&]*)+/g],
];

const LONG_RUN = new RegExp(`\\S{${MAX_TERM_LENGTH + 1},}`, "g");

// Claimed text is replaced with this, not with spaces, so a later pattern (a multi-word name)
// cannot join the words on either side of it into a term the value never states.
const CLAIMED = "\0";

const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

function classify(kind: TermKind, text: string): Term | undefined {
  switch (kind) {
    case "code":
    case "url":
    case "version":
      return { kind, text, caseSensitive: true };
    case "path": {
      // A path needs a leading `/`, `./`, `../` or `~/`, a file extension, or at least two `/`.
      const last = text.replace(/\/$/, "").split("/").pop() ?? "";
      const pathLike =
        /^(?:~|\.{1,2})?\//.test(text) || last.includes(".") || text.split("/").length > 2;
      return pathLike ? { kind, text, caseSensitive: true } : undefined;
    }
    case "hostname": {
      const last = text.split(".").pop()?.toLowerCase() ?? "";
      if (TLDS.has(last) || (last.length === 2 && !FILE_EXTENSIONS.has(last))) {
        return { kind, text, caseSensitive: false };
      }
      return { kind: "identifier", text, caseSensitive: true }; // a file name or dotted name
    }
    case "quantity": {
      // `us` (microseconds) is a unit only in lower case: `1,500 US` is a number and a word.
      const unit = /[a-zµ]+$/i.exec(text)?.[0];
      if (unit !== undefined && unit !== "us" && unit.toLowerCase() === "us") return undefined;
      return { kind, text, caseSensitive: false };
    }
    case "number": {
      // An ordinal (`250,000th`, `3rd`) states the number; the suffix is not part of the term.
      const digits = text.replace(/(?<=\d)(?:st|nd|rd|th)$/i, "");
      return digits.replace(/\D/g, "").length < 2
        ? undefined
        : { kind, text: digits, caseSensitive: false };
    }
    case "identifier": {
      if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(text)) return undefined; // e.g, i.e
      const sensitive = /[_.$]/.test(text) || /[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(text);
      if (sensitive) return { kind, text, caseSensitive: true };
      if (/[A-Za-z0-9]-[A-Za-z0-9]/.test(text)) return { kind, text, caseSensitive: false };
      return undefined;
    }
    case "name": {
      const words = text.split(/[ \t]+/);
      // A name does not start with a stop word or a single capital letter (`L B6ZE` after `1.6`).
      while (
        words.length > 0 &&
        (NAME_STOP.has(words[0] as string) || /^[A-Z]$/.test(words[0] as string))
      ) {
        words.shift();
      }
      return words.length >= 2 ? { kind, text: words.join(" "), caseSensitive: false } : undefined;
    }
  }
}

/** Extracts the checkable terms of a fact value, in order of first appearance, without repeats. */
export function extractTerms(value: string): Term[] {
  return collectTerms(value).terms;
}

function collectTerms(value: string): { terms: Term[]; truncated: boolean } {
  let truncated = value.length > MAX_TERM_INPUT;
  // No term is longer than MAX_TERM_LENGTH, so longer runs without whitespace are blanked first.
  // This also bounds regex backtracking: every pattern then works on short tokens.
  let rest = value.slice(0, MAX_TERM_INPUT).replace(LONG_RUN, (run) => {
    truncated = true;
    return CLAIMED.repeat(run.length);
  });
  const found: { at: number; term: Term }[] = [];
  for (const [kind, pattern] of PATTERNS) {
    rest = rest.replace(pattern, (match: string, ...args: unknown[]) => {
      const groups = args.slice(0, -2);
      const at = args[args.length - 2] as number;
      let text = kind === "code" ? (groups[0] as string).trim() : match;
      if (kind !== "code") text = text.replace(TRAILING_PUNCTUATION, "");
      if (text.length > MAX_TERM_LENGTH) truncated = true;
      if (text === "" || text.length > MAX_TERM_LENGTH) return match;
      const term = classify(kind, text);
      if (!term) return match;
      found.push({ at, term });
      // Blank out the claimed text so later kinds do not match inside it; keep offsets stable.
      return CLAIMED.repeat(match.length);
    });
  }
  found.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const terms: Term[] = [];
  for (const { term } of found) {
    const id = `${term.caseSensitive ? "s" : "i"}:${term.caseSensitive ? term.text : term.text.toLowerCase()}`;
    if (seen.has(id)) continue;
    if (terms.length === MAX_TERMS) {
      truncated = true;
      break;
    }
    seen.add(id);
    terms.push(term);
  }
  return { terms, truncated };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A pattern that finds the term as a whole token: runs of whitespace match any whitespace, a
 * number may be separated from its unit, and the term may not be part of a longer word, number,
 * path or host name.
 */
function termPattern(term: Term): RegExp {
  const words = (text: string) => text.split(/\s+/).map(escapeRegExp).join("\\s+");
  const numeric = term.kind === "number" || term.kind === "quantity";
  const range = numeric ? RANGE_TEXT.exec(term.text) : null;
  const quantity = term.kind === "quantity" ? /^(-?[\d.,]+)\s*(.*)$/.exec(term.text) : null;
  let body: string;
  if (range) {
    // Either range spelling matches the other: 10-20 ms, 10 – 20ms, 10 to 20 ms.
    const unit = range[3] ?? "";
    body = `${escapeRegExp(range[1] ?? "")}${RANGE_PATTERN}${escapeRegExp(range[2] ?? "")}${unit === "" ? "" : `\\s*${words(unit)}`}`;
  } else if (quantity) {
    // A number may be written with or without a space before its unit.
    body = `${words(quantity[1] ?? "")}\\s*${words(quantity[2] ?? "")}`;
  } else if (term.kind === "number" && /^\d{1,3}(?:,?\d{3})+$/.test(term.text)) {
    body = thousands(term.text.replaceAll(",", "")); // 1,000 and 1000 are the same number
  } else {
    body = words(term.text);
  }
  // A number or quantity may follow `~` (about 5 ms), but may not be one group of a larger
  // grouped number (1,000 in 21,000). Other terms may not follow `~` (`~/a` is not `/a`).
  const before = numeric ? "(?<![\\w.-]|(?<!\\d)\\d{1,3},)" : "(?<![\\w./~-])";
  // A slash ends a number, quantity, version, name or hyphenated identifier (`100 km/h`,
  // `MX-5/Miata`); after code, paths, URLs and dotted or underscored names it joins the word.
  const slashEnds =
    numeric ||
    term.kind === "version" ||
    term.kind === "name" ||
    (term.kind === "identifier" && /-/.test(term.text) && !/[_.$]/.test(term.text));
  const joins = slashEnds ? "[.-]" : "[./-]";
  const after = numeric ? `(?![\\w~]|${joins}[\\w]|,\\d{3}(?!\\d))` : `(?![\\w~]|${joins}[\\w])`;
  // `250,000th` and `250,000` state the same number.
  const ordinal = term.kind === "number" ? "(?:st|nd|rd|th)?" : "";
  const flags = term.caseSensitive ? "u" : "iu";
  return new RegExp(`${before}${body}${ordinal}${after}`, flags);
}

const RANGE_TEXT = /^(-?\d[\d.,]*)(?:\s*[-–—]\s*|\s+to\s+)(\d[\d.,]*)\s*(.*)$/;
const RANGE_PATTERN = "(?:\\s*[-–—]\\s*|\\s+to\\s+)";

/** Digits with an optional comma before every group of three from the right. */
function thousands(digits: string): string {
  const head = digits.length % 3 || 3;
  const groups = [digits.slice(0, head)];
  for (let i = head; i < digits.length; i += 3) groups.push(digits.slice(i, i + 3));
  return groups.join(",?");
}

/** Checks that every term of `value` occurs in `region`. */
export function checkTerms(value: string, region: string): TermCheck {
  const { terms, truncated } = collectTerms(value);
  const found: string[] = [];
  const missing: string[] = [];
  for (const term of terms) {
    (termPattern(term).test(region) ? found : missing).push(term.text);
  }
  return { terms, found, missing, truncated };
}
