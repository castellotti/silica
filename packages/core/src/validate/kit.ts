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

/** Runs a checker in a fresh context. */
export function run<T>(
  value: unknown,
  path: string,
  check: (ctx: Ctx, v: unknown, p: string) => T | undefined,
): Validation<T> {
  const ctx = new Ctx();
  return ctx.result(check(ctx, value, path));
}

export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  const segment = /^[A-Za-z_][\w-]*$/.test(key) ? key : JSON.stringify(key);
  if (path === "") return segment.startsWith('"') ? `[${segment}]` : segment;
  return segment.startsWith('"') ? `${path}[${segment}]` : `${path}.${segment}`;
}

export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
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

export function oneOf<const T extends string>(
  ctx: Ctx,
  v: unknown,
  path: string,
  values: readonly T[],
): T | undefined {
  if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
  return ctx.error(path, `must be one of ${values.join(", ")}; got ${describe(v)}`);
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

export function list<T>(
  ctx: Ctx,
  v: unknown,
  path: string,
  item: (ctx: Ctx, v: unknown, path: string) => T | undefined,
): T[] | undefined {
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

/**
 * Reads an optional key: returns `fallback` when absent, otherwise the checked value.
 * `ok` is false when the key was present but invalid.
 */
export function opt<T, F extends T | undefined>(
  ctx: Ctx,
  o: Obj,
  key: string,
  path: string,
  check: (ctx: Ctx, v: unknown, path: string) => T | undefined,
  fallback: F,
): { ok: boolean; value: T | F } {
  if (!(key in o) || o[key] === undefined) return { ok: true, value: fallback };
  const value = check(ctx, o[key], join(path, key));
  return value === undefined ? { ok: false, value: fallback } : { ok: true, value };
}

/** Reads a required key. */
export function req<T>(
  ctx: Ctx,
  o: Obj,
  key: string,
  path: string,
  check: (ctx: Ctx, v: unknown, path: string) => T | undefined,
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
