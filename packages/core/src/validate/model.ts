// Runtime validators for the fact model: `x-silica` v1 and verdicts.

import { FACT_ID_PATTERN } from "../fact-key.ts";
import type {
  Attest,
  Extract,
  FactMode,
  FactSpec,
  Level,
  Locus,
  Pin,
  Problem,
  SourceRecipe,
  Verdict,
  XSilica,
} from "../model.ts";
import { VERIFIED_LEVELS } from "../model.ts";
import {
  bool,
  type Ctx,
  datetime,
  describe,
  int,
  join,
  knownKeys,
  list,
  obj,
  oneOf,
  opt,
  req,
  run,
  str,
  type Validation,
} from "./kit.ts";

export const LEVELS: readonly Level[] = [
  "re-derived",
  "unchanged",
  "terms-present",
  "attested",
  "unverified",
];

export const PROBLEMS: readonly Problem[] = [
  "drifted",
  "stale",
  "expired",
  "source-unreachable",
  "source-not-allowed",
  "no-source",
  "extract-failed",
  "not-covered",
  "deadline",
];

export const FACT_MODES: readonly FactMode[] = ["derived", "pinned", "attested"];

/** Longest regex extractor pattern accepted. */
export const MAX_REGEX_PATTERN = 512;

/** The `x-silica` version this code reads and writes. */
export const XSILICA_VERSION = 1;

const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

// Recipes and remotes hold locations only. These catch credentials pasted into them.

/** Key or parameter name segments that indicate a credential. */
const CREDENTIAL_SEGMENT =
  /(^|[^a-z])(token|tokens|password|passwd|secret|secrets|auth|authorization|credential|credentials|apikey|key|keys|sig|signature|bearer|cookie|cookies|headers?)([^a-z]|$)/i;

/** Well-known token prefixes (GitHub, GitLab, Slack and similar). */
const TOKEN_PREFIX = /^(ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|xox[abpr]-)/i;

const URL_USERINFO = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i;

function isCredentialName(name: string): boolean {
  // Split camelCase so `apiKey` and `clientSecret` are seen as separate words.
  return CREDENTIAL_SEGMENT.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

/**
 * A location (URL, scp-style git remote or path) that must not carry credentials. User info in
 * a URL is refused, except a conventional ssh user name (`ssh://git@host/...`). Query and
 * fragment parameters whose names look like credentials are refused.
 */
export function checkLocation(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path);
  if (s === undefined) return undefined;
  const userinfo = URL_USERINFO.exec(s);
  if (userinfo) {
    const scheme = (userinfo[1] as string).toLowerCase();
    const user = userinfo[2] as string;
    const sshUser =
      (scheme === "ssh" || scheme === "git+ssh") &&
      /^[a-z][a-z0-9._-]{0,31}$/.test(user) &&
      !TOKEN_PREFIX.test(user);
    if (!sshUser) return ctx.error(path, "must not contain credentials (user info in URL)");
  }
  const params = s.split(/[?#]/).slice(1).join("&");
  for (const pair of params.split("&")) {
    const name = pair.split("=")[0] ?? "";
    if (name !== "" && isCredentialName(decodeURIComponentSafe(name))) {
      return ctx.error(path, `must not contain credentials (parameter ${JSON.stringify(name)})`);
    }
  }
  return s;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Reports any key, at any depth, whose name looks like a credential. */
function rejectCredentialKeys(ctx: Ctx, v: unknown, path: string): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      rejectCredentialKeys(ctx, x, join(path, i));
    });
    return;
  }
  if (typeof v !== "object" || v === null) return;
  for (const [key, value] of Object.entries(v)) {
    if (isCredentialName(key))
      ctx.error(join(path, key), "source recipes must not hold credentials");
    else rejectCredentialKeys(ctx, value, join(path, key));
  }
}

/** A repository-relative path with `/` separators: no leading `/`, drive letter, `\` or `..`. */
export function checkRelativePath(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path);
  if (s === undefined) return undefined;
  if (s.startsWith("/") || /^[A-Za-z]:/.test(s)) {
    return ctx.error(path, "must be relative to the repository root");
  }
  if (s.includes("\\")) return ctx.error(path, "must use '/' separators, not '\\'");
  if (s.split("/").some((seg) => seg === "..")) return ctx.error(path, "must not contain '..'");
  return s;
}

export function checkSourceRecipe(ctx: Ctx, v: unknown, path: string): SourceRecipe | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  rejectCredentialKeys(ctx, o, path);
  const kind = req(ctx, o, "kind", path, (c, x, p) =>
    oneOf(c, x, p, ["file", "git", "http", "attested"] as const),
  );
  switch (kind) {
    case "file": {
      knownKeys(ctx, o, path, ["kind", "path"]);
      const p = req(ctx, o, "path", path, str);
      return p === undefined ? undefined : { kind, path: p };
    }
    case "git": {
      knownKeys(ctx, o, path, ["kind", "repo", "ref", "path"]);
      const repo = req(ctx, o, "repo", path, checkLocation);
      const ref = opt(ctx, o, "ref", path, str, undefined);
      const p = req(ctx, o, "path", path, checkRelativePath);
      if (repo === undefined || p === undefined || !ref.ok) return undefined;
      return ref.value === undefined
        ? { kind, repo, path: p }
        : { kind, repo, ref: ref.value, path: p };
    }
    case "http": {
      knownKeys(ctx, o, path, ["kind", "url"]);
      const url = req(ctx, o, "url", path, (c, x, p) => {
        const s = checkLocation(c, x, p);
        if (s !== undefined && !/^https?:\/\/[^\s/?#]+/i.test(s)) {
          return c.error(p, "must be an http(s) URL");
        }
        return s;
      });
      return url === undefined ? undefined : { kind, url };
    }
    case "attested":
      knownKeys(ctx, o, path, ["kind"]);
      return { kind };
    default:
      return undefined;
  }
}

export function checkLocus(ctx: Ctx, v: unknown, path: string): Locus | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const forms = ["section", "field", "codeblock", "body"].filter((k) => Object.hasOwn(o, k));
  if (forms.length !== 1) {
    return ctx.error(path, "must have exactly one of section, field, codeblock, body");
  }
  knownKeys(ctx, o, path, forms);
  const p = join(path, forms[0] as string);
  switch (forms[0]) {
    case "section": {
      const section = str(ctx, o.section, p);
      return section === undefined ? undefined : { section };
    }
    case "field": {
      const field = str(ctx, o.field, p);
      return field === undefined ? undefined : { field };
    }
    case "codeblock": {
      const cb = obj(ctx, o.codeblock, p);
      if (!cb) return undefined;
      knownKeys(ctx, cb, p, ["section", "index"]);
      const section = req(ctx, cb, "section", p, str);
      const index = req(ctx, cb, "index", p, (c, x, q) => int(c, x, q, { min: 0 }));
      if (section === undefined || index === undefined) return undefined;
      return { codeblock: { section, index } };
    }
    default:
      if (o.body !== true) return ctx.error(p, `must be true, got ${describe(o.body)}`);
      return { body: true };
  }
}

/** A literal text anchor: non-empty, but whitespace such as a newline is a valid anchor. */
function anchor(ctx: Ctx, v: unknown, path: string): string | undefined {
  return str(ctx, v, path, { allowBlank: true });
}

function jsonPointer(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { allowEmpty: true });
  if (s === undefined) return undefined;
  if (s !== "" && !s.startsWith("/")) return ctx.error(path, "must be empty or start with '/'");
  if (/~(?![01])/.test(s)) return ctx.error(path, "'~' must be followed by 0 or 1 (RFC 6901)");
  return s;
}

function regexPattern(ctx: Ctx, v: unknown, path: string): string | undefined {
  return str(ctx, v, path, { maxLength: MAX_REGEX_PATTERN });
}

function regexFlags(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { allowEmpty: true });
  if (s === undefined) return undefined;
  if (!/^[imsu]*$/.test(s) || new Set(s).size !== s.length) {
    return ctx.error(path, "may contain only i, m, s, u, each at most once");
  }
  return s;
}

export function checkExtract(ctx: Ctx, v: unknown, path: string): Extract | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const kind = req(ctx, o, "kind", path, (c, x, p) =>
    oneOf(c, x, p, [
      "whole",
      "md-section",
      "md-codeblock",
      "json-pointer",
      "text-between",
      "regex",
    ] as const),
  );
  switch (kind) {
    case "whole":
      knownKeys(ctx, o, path, ["kind"]);
      return { kind };
    case "md-section": {
      knownKeys(ctx, o, path, ["kind", "heading", "level"]);
      const heading = req(ctx, o, "heading", path, str);
      const level = opt(
        ctx,
        o,
        "level",
        path,
        (c, x, p) => int(c, x, p, { min: 1, max: 6 }),
        undefined,
      );
      if (heading === undefined || !level.ok) return undefined;
      return level.value === undefined ? { kind, heading } : { kind, heading, level: level.value };
    }
    case "md-codeblock": {
      knownKeys(ctx, o, path, ["kind", "heading", "index"]);
      const heading = req(ctx, o, "heading", path, str);
      const index = opt(ctx, o, "index", path, (c, x, p) => int(c, x, p, { min: 0 }), 0);
      if (heading === undefined || !index.ok) return undefined;
      return { kind, heading, index: index.value };
    }
    case "json-pointer": {
      knownKeys(ctx, o, path, ["kind", "pointer"]);
      const pointer = req(ctx, o, "pointer", path, jsonPointer);
      return pointer === undefined ? undefined : { kind, pointer };
    }
    case "text-between": {
      knownKeys(ctx, o, path, ["kind", "start", "end"]);
      const start = req(ctx, o, "start", path, anchor);
      const end = req(ctx, o, "end", path, anchor);
      if (start === undefined || end === undefined) return undefined;
      return { kind, start, end };
    }
    case "regex": {
      knownKeys(ctx, o, path, ["kind", "pattern", "group", "flags"]);
      const pattern = req(ctx, o, "pattern", path, regexPattern);
      const group = opt(
        ctx,
        o,
        "group",
        path,
        (c, x, p) => int(c, x, p, { min: 0, max: 99 }),
        undefined,
      );
      const flags = opt(ctx, o, "flags", path, regexFlags, undefined);
      if (pattern === undefined || !group.ok || !flags.ok) return undefined;
      try {
        // Compile with the flags that will be used, since flags change what is valid (e.g. `u`).
        new RegExp(pattern, flags.value ?? "");
      } catch {
        return ctx.error(
          join(path, "pattern"),
          "is not a valid regular expression with these flags",
        );
      }
      const out: Extract = { kind, pattern };
      if (group.value !== undefined) out.group = group.value;
      if (flags.value !== undefined) out.flags = flags.value;
      return out;
    }
    default:
      return undefined;
  }
}

export function checkPin(ctx: Ctx, v: unknown, path: string): Pin | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["sha256", "rev", "at"]);
  const sha256 = req(ctx, o, "sha256", path, (c, x, p) =>
    str(c, x, p, { pattern: SHA256_HEX, patternHint: "64 lowercase hex characters" }),
  );
  const rev = opt(ctx, o, "rev", path, str, undefined);
  const at = req(ctx, o, "at", path, datetime);
  if (sha256 === undefined || at === undefined || !rev.ok) return undefined;
  return rev.value === undefined ? { sha256, at } : { sha256, rev: rev.value, at };
}

export function checkAttest(ctx: Ctx, v: unknown, path: string): Attest | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["by", "at", "expires"]);
  const by = req(ctx, o, "by", path, (c, x, p) =>
    str(c, x, p, { pattern: /^human:\S+$/, patternHint: "human:<id>" }),
  );
  const at = req(ctx, o, "at", path, datetime);
  const expires = req(ctx, o, "expires", path, datetime);
  if (by === undefined || at === undefined || expires === undefined) return undefined;
  if (Date.parse(expires) <= Date.parse(at)) {
    return ctx.error(join(path, "expires"), "must be later than 'at'");
  }
  return { by, at, expires };
}

export function checkFactSpec(ctx: Ctx, v: unknown, path: string): FactSpec | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["id", "at", "source", "mode", "extract", "pin", "attest"]);
  const errorsBefore = ctx.errors.length;
  const id = req(ctx, o, "id", path, (c, x, p) =>
    str(c, x, p, { pattern: FACT_ID_PATTERN, patternHint: "[a-z0-9-]+" }),
  );
  const at = req(ctx, o, "at", path, checkLocus);
  const source = opt(
    ctx,
    o,
    "source",
    path,
    (c, x, p) => str(c, x, p, { pattern: SOURCE_ID, patternHint: "a source id" }),
    undefined,
  );
  const mode = opt(ctx, o, "mode", path, (c, x, p) => oneOf(c, x, p, FACT_MODES), undefined);
  const extract = opt(ctx, o, "extract", path, checkExtract, undefined);
  const pin = opt(ctx, o, "pin", path, checkPin, undefined);
  const attest = opt(ctx, o, "attest", path, checkAttest, undefined);
  if (id === undefined || at === undefined || ctx.errors.length > errorsBefore) return undefined;

  const m = mode.value;
  if (m === "derived" || m === "pinned") {
    if (source.value === undefined)
      ctx.error(join(path, "source"), `is required when mode is ${m}`);
    if (extract.value === undefined)
      ctx.error(join(path, "extract"), `is required when mode is ${m}`);
  }
  if (m === "pinned" && pin.value === undefined)
    ctx.error(join(path, "pin"), "is required when mode is pinned");
  if (m === "attested" && attest.value === undefined) {
    ctx.error(join(path, "attest"), "is required when mode is attested");
  }
  if (m !== "attested" && attest.value !== undefined) {
    ctx.warn(join(path, "attest"), "is ignored unless mode is attested");
  }
  if (m === undefined && source.value !== undefined) {
    ctx.warn(join(path, "mode"), "is missing, so this fact cannot be verified");
  }
  if (ctx.errors.length > errorsBefore) return undefined;

  const out: FactSpec = { id, at };
  if (source.value !== undefined) out.source = source.value;
  if (m !== undefined) out.mode = m;
  if (extract.value !== undefined) out.extract = extract.value;
  if (pin.value !== undefined) out.pin = pin.value;
  if (attest.value !== undefined) out.attest = attest.value;
  return out;
}

export function checkXSilica(ctx: Ctx, v: unknown, path: string): XSilica | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const version = req(ctx, o, "v", path, (c, x, p) => int(c, x, p, { min: 1 }));
  if (version === undefined) return undefined;
  if (version !== XSILICA_VERSION) {
    return ctx.error(
      join(path, "v"),
      `version ${version} is not supported; this Silica reads version ${XSILICA_VERSION}`,
    );
  }
  knownKeys(ctx, o, path, ["v", "sources", "facts"]);

  const sources: Record<string, SourceRecipe> = {};
  let ok = true;
  if (o.sources !== undefined) {
    const so = obj(ctx, o.sources, join(path, "sources"));
    if (!so) ok = false;
    else {
      for (const [id, recipe] of Object.entries(so)) {
        const p = join(join(path, "sources"), id);
        if (!SOURCE_ID.test(id)) {
          ctx.error(
            p,
            "source id must start with a letter or digit and use only letters, digits, '.', '_', '-'",
          );
          ok = false;
          continue;
        }
        const checked = checkSourceRecipe(ctx, recipe, p);
        if (checked === undefined) ok = false;
        else sources[id] = checked;
      }
    }
  }

  const facts = opt(ctx, o, "facts", path, (c, x, p) => list(c, x, p, checkFactSpec), []);
  if (!facts.ok || !ok) return undefined;

  const seen = new Set<string>();
  facts.value.forEach((fact, i) => {
    const p = join(join(path, "facts"), i);
    if (seen.has(fact.id)) ctx.error(join(p, "id"), `duplicate fact id ${JSON.stringify(fact.id)}`);
    seen.add(fact.id);
    if (fact.source !== undefined && !Object.hasOwn(sources, fact.source)) {
      ctx.warn(
        join(p, "source"),
        `no recipe for source ${JSON.stringify(fact.source)} under sources`,
      );
    }
  });
  if (ctx.errors.length > 0) return undefined;
  return { v: XSILICA_VERSION, sources, facts: facts.value };
}

/** Validates an `x-silica` block. The path prefix defaults to `x-silica`. */
export function validateXSilica(value: unknown, path = "x-silica"): Validation<XSilica> {
  return run(value, path, checkXSilica);
}

export function checkVerdict(ctx: Ctx, v: unknown, path: string): Verdict | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(
    ctx,
    o,
    path,
    [
      "level",
      "verified",
      "problem",
      "detail",
      "source",
      "checkedAt",
      "cached",
      "missingTerms",
      "liveValue",
    ],
    "error",
  );
  const errorsBefore = ctx.errors.length;
  const level = req(ctx, o, "level", path, (c, x, p) => oneOf(c, x, p, LEVELS));
  const verified = req(ctx, o, "verified", path, bool);
  const problem = opt(ctx, o, "problem", path, (c, x, p) => oneOf(c, x, p, PROBLEMS), undefined);
  const detail = req(ctx, o, "detail", path, str);
  const source = opt(ctx, o, "source", path, checkVerdictSource, undefined);
  const checkedAt = req(ctx, o, "checkedAt", path, datetime);
  const cached = req(ctx, o, "cached", path, bool);
  const missingTerms = opt(
    ctx,
    o,
    "missingTerms",
    path,
    (c, x, p) => list(c, x, p, (c2, y, q) => str(c2, y, q)),
    undefined,
  );
  const liveValue = opt(
    ctx,
    o,
    "liveValue",
    path,
    (c, x, p) => str(c, x, p, { allowEmpty: true }),
    undefined,
  );
  if (
    level === undefined ||
    verified === undefined ||
    detail === undefined ||
    checkedAt === undefined ||
    cached === undefined ||
    ctx.errors.length > errorsBefore
  ) {
    return undefined;
  }

  // Invariants: the verified flag can never disagree with the level (fail closed).
  const shouldBeVerified = VERIFIED_LEVELS.includes(level);
  if (verified !== shouldBeVerified) {
    return ctx.error(join(path, "verified"), `must be ${shouldBeVerified} for level ${level}`);
  }
  if (level === "unverified" && problem.value === undefined) {
    return ctx.error(join(path, "problem"), "is required when level is unverified");
  }
  if (verified && problem.value !== undefined) {
    return ctx.error(join(path, "problem"), "must be absent on a verified level");
  }
  if ((problem.value === "drifted") !== (liveValue.value !== undefined)) {
    return ctx.error(join(path, "liveValue"), "must be present exactly when problem is drifted");
  }

  const out: Verdict = { level, verified, detail, checkedAt, cached };
  if (problem.value !== undefined) out.problem = problem.value;
  if (source.value !== undefined) out.source = source.value;
  if (missingTerms.value !== undefined) out.missingTerms = missingTerms.value;
  if (liveValue.value !== undefined) out.liveValue = liveValue.value;
  return out;
}

function checkVerdictSource(ctx: Ctx, v: unknown, path: string): Verdict["source"] {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["id", "resource", "rev"], "error");
  const id = req(ctx, o, "id", path, str);
  const resource = req(ctx, o, "resource", path, str);
  const rev = opt(ctx, o, "rev", path, str, undefined);
  if (id === undefined || resource === undefined || !rev.ok) return undefined;
  return rev.value === undefined ? { id, resource } : { id, resource, rev: rev.value };
}

export function validateVerdict(value: unknown, path = "verdict"): Validation<Verdict> {
  return run(value, path, checkVerdict);
}

export function validateFactSpec(value: unknown, path = "fact"): Validation<FactSpec> {
  return run(value, path, checkFactSpec);
}

export function validateSourceRecipe(value: unknown, path = "source"): Validation<SourceRecipe> {
  return run(value, path, checkSourceRecipe);
}

export function validateExtract(value: unknown, path = "extract"): Validation<Extract> {
  return run(value, path, checkExtract);
}

export function validateLocus(value: unknown, path = "at"): Validation<Locus> {
  return run(value, path, checkLocus);
}

export function isLevel(v: unknown): v is Level {
  return typeof v === "string" && (LEVELS as readonly string[]).includes(v);
}

export function isProblem(v: unknown): v is Problem {
  return typeof v === "string" && (PROBLEMS as readonly string[]).includes(v);
}
