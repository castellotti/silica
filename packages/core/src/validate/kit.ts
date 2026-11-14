// A small dependency-free toolkit for runtime validation with precise error paths.

export interface Issue {
  /** Location of the problem, e.g. `x-silica.facts[2].extract.heading`. */
  path: string;
  message: string;
}

export type Validation<T> =
  | { ok: true; value: T; warnings: Issue[] }
  | { ok: false; errors: Issue[]; warnings: Issue[] };

/** Collects errors and warnings while a value is checked. */
export class Ctx {
  readonly errors: Issue[] = [];
  readonly warnings: Issue[] = [];

  error(path: string, message: string): undefined {
    this.errors.push({ path, message });
    return undefined;
  }

  warn(path: string, message: string): void {
    this.warnings.push({ path, message });
  }

  /** Wraps a checked value as a result: ok only if no error was recorded. */
  result<T>(value: T | undefined): Validation<T> {
    if (this.errors.length > 0 || value === undefined) {
      if (this.errors.length === 0) this.errors.push({ path: "", message: "invalid value" });
      return { ok: false, errors: this.errors, warnings: this.warnings };
    }
    return { ok: true, value, warnings: this.warnings };
  }
}

/** Checks `v` at `path`, recording problems in `ctx`; undefined when invalid. */
export type Checker<T> = (ctx: Ctx, v: unknown, path: string) => T | undefined;

/** Runs a checker in a fresh context. */
export function run<T>(value: unknown, path: string, check: Checker<T>): Validation<T> {
  const ctx = new Ctx();
  return ctx.result(check(ctx, value, path));
}

const PLAIN_KEY = /^[A-Za-z_][\w-]*$/;

/** Appends keys to a path: `join("a", "b", 2, "c d")` is `a.b[2]["c d"]`. */
export function join(path: string, ...keys: Array<string | number>): string {
  let out = path;
  for (const key of keys) {
    if (typeof key === "number") out = `${out}[${key}]`;
    else if (!PLAIN_KEY.test(key)) out = `${out}[${JSON.stringify(key)}]`;
    else out = out === "" ? key : `${out}.${key}`;
  }
  return out;
}

export type Obj = Record<string, unknown>;

/**
 * Whether `s` holds an ASCII control character (C0 or DEL) or, unless `allowSpace`, a space.
 * URL parsers silently drop tabs and newlines, which can undo a lexical check.
 */
export function hasControlChar(s: string, allowSpace = false): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c === 0x20 && !allowSpace)) return true;
  }
  return false;
}

/** An object whose prototype is `Object.prototype` or null (not an array, Map, Date or class instance). */
export function isPlainObject(v: unknown): v is Obj {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "a mapping";
  return `${typeof v} ${JSON.stringify(v)}`;
}

export function obj(ctx: Ctx, v: unknown, path: string): Obj | undefined {
  if (isObj(v)) return v;
  return ctx.error(path, `expected a mapping, got ${describe(v)}`);
}

/** An optional nested mapping: absent reads as `{}`; undefined only when present and invalid. */
export function section(ctx: Ctx, v: unknown, path: string): Obj | undefined {
  return v === undefined ? {} : obj(ctx, v, path);
}

/** Reports keys not in `known`, as warnings (consume tolerantly) or errors. */
export function knownKeys(
  ctx: Ctx,
  o: Obj,
  path: string,
  known: readonly string[],
  severity: "warning" | "error" = "warning",
): void {
  for (const key of Object.keys(o)) {
    if (known.includes(key)) continue;
    const message = `unknown key ${JSON.stringify(key)}`;
    if (severity === "error") ctx.error(join(path, key), message);
    else ctx.warn(join(path, key), `${message} (kept, not interpreted)`);
  }
}

interface StrOpts {
  pattern?: RegExp;
  patternHint?: string;
  /** Accept the empty string. */
  allowEmpty?: boolean;
  /** Accept a non-empty string made only of whitespace (e.g. a newline anchor). */
  allowBlank?: boolean;
  maxLength?: number;
}

export function str(ctx: Ctx, v: unknown, path: string, opts: StrOpts = {}): string | undefined {
  if (typeof v !== "string") return ctx.error(path, `expected a string, got ${describe(v)}`);
  const empty = opts.allowBlank ? v === "" : v.trim() === "";
  if (!opts.allowEmpty && empty) return ctx.error(path, "must not be empty");
  if (opts.maxLength !== undefined && v.length > opts.maxLength) {
    return ctx.error(path, `must be at most ${opts.maxLength} characters`);
  }
  if (opts.pattern && !opts.pattern.test(v)) {
    return ctx.error(path, `must match ${opts.patternHint ?? String(opts.pattern)}`);
  }
  return v;
}

/** A checker for strings matching `pattern`, described by `hint` in errors. */
export function matching(pattern: RegExp, hint: string): Checker<string> {
  return (ctx, v, path) => str(ctx, v, path, { pattern, patternHint: hint });
}

/**
 * A branch name git cannot read as an option or a refspec: no leading `-`, no `:`, `..`, `@{`,
 * `^`, `~`, spaces or control characters.
 */
export const BRANCH =
  /^(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)(?!.*[/.]$)[A-Za-z0-9._/+-]{1,255}$/;

export const branchName = matching(
  BRANCH,
  "a branch name (letters, digits, '.', '_', '/', '+', '-'; not starting with '-')",
);

/** A store id: lowercase letters, digits and `-`, starting with a letter or digit. */
export const STORE_ID = /^[a-z0-9][a-z0-9-]*$/;
export const storeId = matching(STORE_ID, "lowercase letters, digits and '-'");

export function isOneOf<T extends string>(values: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (values as readonly string[]).includes(v);
}

export function oneOf<const T extends string>(
  ctx: Ctx,
  v: unknown,
  path: string,
  values: readonly T[],
): T | undefined {
  if (isOneOf(values, v)) return v;
  return ctx.error(path, `must be one of ${values.join(", ")}; got ${describe(v)}`);
}

/** A checker accepting only `values`. */
export function enumOf<const T extends string>(values: readonly T[]): Checker<T> {
  return (ctx, v, path) => oneOf(ctx, v, path, values);
}

export function bool(ctx: Ctx, v: unknown, path: string): boolean | undefined {
  if (typeof v === "boolean") return v;
  return ctx.error(path, `expected true or false, got ${describe(v)}`);
}

export function int(
  ctx: Ctx,
  v: unknown,
  path: string,
  range: { min?: number; max?: number } = {},
): number | undefined {
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return ctx.error(path, `expected an integer, got ${describe(v)}`);
  }
  if (range.min !== undefined && v < range.min)
    return ctx.error(path, `must be at least ${range.min}`);
  if (range.max !== undefined && v > range.max)
    return ctx.error(path, `must be at most ${range.max}`);
  return v;
}

/** A checker for integers within `range`. */
export function intIn(range: { min?: number; max?: number }): Checker<number> {
  return (ctx, v, path) => int(ctx, v, path, range);
}

export function list<T>(ctx: Ctx, v: unknown, path: string, item: Checker<T>): T[] | undefined {
  if (!Array.isArray(v)) return ctx.error(path, `expected a list, got ${describe(v)}`);
  const out: T[] = [];
  let failed = false;
  v.forEach((entry, i) => {
    const checked = item(ctx, entry, join(path, i));
    if (checked === undefined) failed = true;
    else out.push(checked);
  });
  return failed ? undefined : out;
}

/** A checker for lists whose items all pass `item`. */
export function listOf<T>(item: Checker<T>): Checker<T[]> {
  return (ctx, v, path) => list(ctx, v, path, item);
}

/** Reports each item whose `field` repeats an earlier item's, at `listPath[i].field`. */
export function reportDuplicates<T, K extends keyof T & string>(
  ctx: Ctx,
  items: readonly T[],
  listPath: string,
  field: K,
  noun: string,
): void {
  const seen = new Set<T[K]>();
  items.forEach((item, i) => {
    const value = item[field];
    if (seen.has(value)) {
      ctx.error(join(listPath, i, field), `duplicate ${noun} ${JSON.stringify(value)}`);
    }
    seen.add(value);
  });
}

/**
 * Reads an optional key: returns `fallback` (default undefined) when absent, otherwise the
 * checked value. `ok` is false when the key was present but invalid.
 */
export function opt<T, F extends T | undefined = undefined>(
  ctx: Ctx,
  o: Obj,
  key: string,
  path: string,
  check: Checker<T>,
  fallback?: F,
): { ok: boolean; value: T | F } {
  const absent = fallback as F;
  if (!(key in o) || o[key] === undefined) return { ok: true, value: absent };
  const value = check(ctx, o[key], join(path, key));
  return value === undefined ? { ok: false, value: absent } : { ok: true, value };
}

/** Reads a required key. */
export function req<T>(
  ctx: Ctx,
  o: Obj,
  key: string,
  path: string,
  check: Checker<T>,
): T | undefined {
  if (!(key in o) || o[key] === undefined) return ctx.error(join(path, key), "is required");
  return check(ctx, o[key], join(path, key));
}

/** ISO 8601 datetime with an explicit UTC offset (or `Z`). */
const DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function validCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function isDatetime(v: string): boolean {
  const m = DATETIME.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s = "0", oh = "0", om = "0"] = m.slice(1);
  return (
    validCalendarDate(Number(y), Number(mo), Number(d)) &&
    Number(h) < 24 &&
    Number(mi) < 60 &&
    Number(s) < 60 &&
    Number(oh) < 24 &&
    Number(om) < 60
  );
}

export function datetime(ctx: Ctx, v: unknown, path: string): string | undefined {
  if (typeof v !== "string") {
    return ctx.error(path, `expected a quoted ISO 8601 datetime string, got ${describe(v)}`);
  }
  if (!isDatetime(v)) return ctx.error(path, "must be an ISO 8601 datetime with a UTC offset");
  return v;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A calendar date without time, `YYYY-MM-DD`. */
export function isDate(v: string): boolean {
  const m = DATE.exec(v);
  return m !== null && validCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

const DURATION = /^(\d+)(ms|s|m|h|d)$/;
const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Parses a duration such as `90s`, `5m`, `1h`, `0s` into milliseconds. */
export function parseDuration(v: string): number | undefined {
  const m = DURATION.exec(v);
  if (!m) return undefined;
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

export function duration(ctx: Ctx, v: unknown, path: string): number | undefined {
  const ms = typeof v === "string" ? parseDuration(v) : undefined;
  if (ms === undefined || !Number.isSafeInteger(ms)) {
    return ctx.error(path, `expected a duration such as 30s, 5m, 1h or 1d; got ${describe(v)}`);
  }
  return ms;
}
