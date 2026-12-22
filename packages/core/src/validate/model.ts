// Runtime validators for the fact model: `x-silica` v1 and verdicts.

import { AUDIENCES, type StoreListing } from "../config.ts";
import { FACT_ID_HINT, FACT_ID_PATTERN } from "../fact-key.ts";
import type {
  Attest,
  Extract,
  FactSpec,
  Level,
  Locus,
  Pin,
  Problem,
  SourceRecipe,
  Verdict,
  XSilica,
} from "../model.ts";
import {
  FACT_MODES,
  LEVELS,
  MAX_ATTEST_REF,
  MAX_ATTEST_SAID,
  PROBLEMS,
  VERIFIED_LEVELS,
} from "../model.ts";
import {
  bool,
  branchName,
  Ctx,
  datetime,
  describe,
  enumOf,
  hasControlChar,
  type Issue,
  intIn,
  isOneOf,
  isPlainObject,
  join,
  knownKeys,
  listOf,
  matching,
  obj,
  opt,
  req,
  run,
  section,
  storeId,
  str,
  type Validation,
} from "./kit.ts";

/** Longest regex extractor pattern accepted. */
export const MAX_REGEX_PATTERN = 512;

/** The `x-silica` version this code reads and writes. */
export const XSILICA_VERSION = 1;

const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const SOURCE_KINDS = ["file", "git", "http", "attested"] as const;
const EXTRACT_KINDS = [
  "whole",
  "md-section",
  "md-codeblock",
  "json-pointer",
  "text-between",
  "regex",
] as const;
const LOCUS_FORMS = ["section", "field", "codeblock", "body"] as const;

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
  // URL parsers drop tabs and newlines, so `.\t.` would become `..` after any lexical check.
  if (hasControlChar(s)) {
    return ctx.error(path, "must not contain spaces or control characters");
  }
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

function httpUrl(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = checkLocation(ctx, v, path);
  if (s !== undefined && !/^https?:\/\/[^\s/?#]+/i.test(s)) {
    return ctx.error(path, "must be an http(s) URL");
  }
  return s;
}

export function checkSourceRecipe(ctx: Ctx, v: unknown, path: string): SourceRecipe | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  rejectCredentialKeys(ctx, o, path);
  const kind = req(ctx, o, "kind", path, enumOf(SOURCE_KINDS));
  switch (kind) {
    case "file": {
      knownKeys(ctx, o, path, ["kind", "path"]);
      const p = req(ctx, o, "path", path, str);
      return p === undefined ? undefined : { kind, path: p };
    }
    case "git": {
      knownKeys(ctx, o, path, ["kind", "repo", "ref", "path"]);
      const repo = req(ctx, o, "repo", path, checkLocation);
      const ref = opt(ctx, o, "ref", path, str);
      const p = req(ctx, o, "path", path, checkRelativePath);
      if (repo === undefined || p === undefined || !ref.ok) return undefined;
      return ref.value === undefined
        ? { kind, repo, path: p }
        : { kind, repo, ref: ref.value, path: p };
    }
    case "http": {
      knownKeys(ctx, o, path, ["kind", "url"]);
      const url = req(ctx, o, "url", path, httpUrl);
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
  const forms = LOCUS_FORMS.filter((k) => Object.hasOwn(o, k));
  const form = forms[0];
  if (forms.length !== 1 || form === undefined) {
    return ctx.error(path, "must have exactly one of section, field, codeblock, body");
  }
  knownKeys(ctx, o, path, forms);
  const p = join(path, form);
  switch (form) {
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
      const index = req(ctx, cb, "index", p, intIn({ min: 0 }));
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

/** What regex extractor flags may hold; shared by the validator and the extractor. */
export const REGEX_FLAGS_RULE = "may contain only i, m, s, u, each at most once";

/** Regex extractor flags: only i, m, s and u, each at most once. */
export function isRegexFlags(flags: string): boolean {
  return /^[imsu]*$/.test(flags) && new Set(flags).size === flags.length;
}

function regexFlags(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { allowEmpty: true });
  if (s === undefined) return undefined;
  if (!isRegexFlags(s)) return ctx.error(path, REGEX_FLAGS_RULE);
  return s;
}

export function checkExtract(ctx: Ctx, v: unknown, path: string): Extract | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const kind = req(ctx, o, "kind", path, enumOf(EXTRACT_KINDS));
  switch (kind) {
    case "whole":
      knownKeys(ctx, o, path, ["kind"]);
      return { kind };
    case "md-section": {
      knownKeys(ctx, o, path, ["kind", "heading", "level"]);
      const heading = req(ctx, o, "heading", path, str);
      const level = opt(ctx, o, "level", path, intIn({ min: 1, max: 6 }));
      if (heading === undefined || !level.ok) return undefined;
      return level.value === undefined ? { kind, heading } : { kind, heading, level: level.value };
    }
    case "md-codeblock": {
      knownKeys(ctx, o, path, ["kind", "heading", "index"]);
      const heading = req(ctx, o, "heading", path, str);
      const index = opt(ctx, o, "index", path, intIn({ min: 0 }), 0);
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
      const group = opt(ctx, o, "group", path, intIn({ min: 0, max: 99 }));
      const flags = opt(ctx, o, "flags", path, regexFlags);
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
  knownKeys(ctx, o, path, ["sha256", "rev", "at", "fact"]);
  const hex = matching(SHA256_HEX, "64 lowercase hex characters");
  const sha256 = req(ctx, o, "sha256", path, hex);
  const rev = opt(ctx, o, "rev", path, str);
  const at = req(ctx, o, "at", path, datetime);
  const fact = opt(ctx, o, "fact", path, hex);
  if (sha256 === undefined || at === undefined || !rev.ok || !fact.ok) return undefined;
  const pin: Pin = { sha256, at };
  if (rev.value !== undefined) pin.rev = rev.value;
  if (fact.value !== undefined) pin.fact = fact.value;
  return pin;
}

export function checkAttest(ctx: Ctx, v: unknown, path: string): Attest | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["by", "at", "expires", "ref", "said"]);
  const by = req(ctx, o, "by", path, matching(/^human:\S+$/, "human:<id>"));
  const at = req(ctx, o, "at", path, datetime);
  const expires = req(ctx, o, "expires", path, datetime);
  const ref = opt(ctx, o, "ref", path, attestRef);
  const said = opt(ctx, o, "said", path, attestSaid);
  if (by === undefined || at === undefined || expires === undefined || !ref.ok || !said.ok) {
    return undefined;
  }
  if (Date.parse(expires) <= Date.parse(at)) {
    return ctx.error(join(path, "expires"), "must be later than 'at'");
  }
  const out: Attest = { by, at, expires };
  if (ref.value !== undefined) out.ref = ref.value;
  if (said.value !== undefined) out.said = said.value;
  return out;
}

/** Any control character, C0 or C1 (C1 includes NEL, which some readers take as a line break). */
const CONTROL = /\p{Cc}/u;
/** Line and paragraph separators, and the bidirectional controls that can make text read wrongly. */
const NOT_ONE_LINE = /[\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Where an attestation was made: one line, never fetched. */
function attestRef(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { maxLength: MAX_ATTEST_REF });
  if (s === undefined) return undefined;
  if (CONTROL.test(s) || NOT_ONE_LINE.test(s)) {
    return ctx.error(path, "must be one line without control characters");
  }
  return s;
}

/** A person's own words: any text but control characters other than line breaks and tabs. */
function attestSaid(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { maxLength: MAX_ATTEST_SAID });
  if (s === undefined) return undefined;
  if (CONTROL.test(s.replace(/[\t\r\n]/g, " "))) {
    return ctx.error(path, "must not hold control characters");
  }
  return s;
}

export function checkFactSpec(ctx: Ctx, v: unknown, path: string): FactSpec | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["id", "at", "source", "mode", "extract", "pin", "attest"]);
  const errorsBefore = ctx.errors.length;
  const id = req(ctx, o, "id", path, matching(FACT_ID_PATTERN, FACT_ID_HINT));
  const at = req(ctx, o, "at", path, checkLocus);
  const source = opt(ctx, o, "source", path, matching(SOURCE_ID, "a source id"));
  const mode = opt(ctx, o, "mode", path, enumOf(FACT_MODES));
  const extract = opt(ctx, o, "extract", path, checkExtract);
  const pin = opt(ctx, o, "pin", path, checkPin);
  const attest = opt(ctx, o, "attest", path, checkAttest);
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

/** Longest `access` text of a listed store. */
const MAX_ACCESS_LENGTH = 200;

/** `x-silica.store` on a directory concept: the store it lists. Unknown keys are errors. */
export function checkStoreListing(ctx: Ctx, v: unknown, path: string): StoreListing | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["id", "remote", "branch", "format", "audience", "access"], "error");
  const before = ctx.errors.length;
  const id = req(ctx, o, "id", path, storeId);
  const remote = req(ctx, o, "remote", path, checkLocation);
  const branch = opt(ctx, o, "branch", path, branchName);
  const format = opt(ctx, o, "format", path, enumOf(["okf", "obsidian"]), "okf");
  const audience = req(ctx, o, "audience", path, enumOf(AUDIENCES));
  const access = req(ctx, o, "access", path, (c, x, p) => {
    const text = str(c, x, p, { maxLength: MAX_ACCESS_LENGTH });
    if (text !== undefined && hasControlChar(text, true)) {
      return c.error(p, "must not contain control characters");
    }
    return text;
  });
  if (ctx.errors.length > before || id === undefined || remote === undefined) return undefined;
  if (audience === undefined || access === undefined) return undefined;
  const out: StoreListing = { id, remote, format: format.value, audience, access };
  if (branch.value !== undefined) out.branch = branch.value;
  return out;
}

/**
 * Checks an `x-silica` block as a whole: undefined when anything in it is invalid. Config and
 * test code use this; the store reader uses `readXSilica`, which keeps what is valid.
 */
export function checkXSilica(ctx: Ctx, v: unknown, path: string): XSilica | undefined {
  const before = ctx.errors.length;
  const xs = readBlock(ctx, v, path);
  return ctx.errors.length > before ? undefined : xs;
}

/**
 * Reads an `x-silica` block, keeping every part that is valid. One bad fact entry or source recipe
 * is reported and left out; it does not take its siblings with it. A fact entry whose `id` and `at`
 * are valid but whose other keys are not is kept as a fact with no mode, source or pin, so it is
 * served as unverified. Undefined only when the block cannot be read at all (not a mapping, or an
 * unsupported `v`). Duplicate fact ids: the first is kept, later ones are errors.
 */
function readBlock(ctx: Ctx, v: unknown, path: string, unpinned?: FactSpec[]): XSilica | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const version = req(ctx, o, "v", path, intIn({ min: 1 }));
  if (version === undefined) return undefined;
  if (version !== XSILICA_VERSION) {
    return ctx.error(
      join(path, "v"),
      `version ${version} is not supported; this Silica reads version ${XSILICA_VERSION}`,
    );
  }
  knownKeys(ctx, o, path, ["v", "sources", "facts", "store"]);

  const sources: Record<string, SourceRecipe> = {};
  const sp = join(path, "sources");
  for (const [id, recipe] of Object.entries(section(ctx, o.sources, sp) ?? {})) {
    const p = join(sp, id);
    if (!SOURCE_ID.test(id)) {
      ctx.error(
        p,
        "source id must start with a letter or digit and use only letters, digits, '.', '_', '-'",
      );
      continue;
    }
    const checked = checkSourceRecipe(ctx, recipe, p);
    if (checked !== undefined) sources[id] = checked;
  }

  const fp = join(path, "facts");
  const facts: FactSpec[] = [];
  const seen = new Set<string>();
  const entries = o.facts === undefined ? [] : Array.isArray(o.facts) ? o.facts : undefined;
  if (entries === undefined) ctx.error(fp, `expected a list, got ${describe(o.facts)}`);
  (entries ?? []).forEach((entry: unknown, i) => {
    const p = join(fp, i);
    const checked = checkFactSpec(ctx, entry, p);
    const spec = checked ?? readableFact(entry);
    if (spec === undefined) return;
    if (seen.has(spec.id)) {
      ctx.error(join(p, "id"), `duplicate fact id ${JSON.stringify(spec.id)}`);
      return;
    }
    seen.add(spec.id);
    // Only the kept entry of an id may be restored: a duplicate must not attach to it.
    if (checked === undefined && unpinned !== undefined) {
      const missing = unpinnedFact(entry);
      if (missing !== undefined) unpinned.push(missing);
    }
    facts.push(spec);
    if (spec.source !== undefined && !Object.hasOwn(sources, spec.source)) {
      ctx.warn(
        join(p, "source"),
        `no recipe for source ${JSON.stringify(spec.source)} under sources`,
      );
    }
  });

  const store = opt(ctx, o, "store", path, checkStoreListing);
  const out: XSilica = { v: XSILICA_VERSION, sources, facts };
  if (store.value !== undefined) out.store = store.value;
  return out;
}

/**
 * A fact entry that is invalid only because it is `pinned` and has no pin: the entry as written.
 * Such a fact is served unverified (its entry is an error), but `silica pin` can restore it.
 */
function unpinnedFact(entry: unknown): FactSpec | undefined {
  if (!isPlainObject(entry) || entry.mode !== "pinned" || entry.pin !== undefined) return undefined;
  const probe = new Ctx();
  const standIn = { sha256: "0".repeat(64), at: "2000-01-01T00:00:00Z" };
  const spec = checkFactSpec(probe, { ...entry, pin: standIn }, "");
  if (spec === undefined || probe.errors.length > 0) return undefined;
  const { pin: _pin, ...rest } = spec;
  return rest;
}

/** The `id` and `at` of an invalid fact entry, when both are valid on their own. */
function readableFact(entry: unknown): FactSpec | undefined {
  const probe = new Ctx();
  const o = obj(probe, entry, "");
  if (!o) return undefined;
  const id = req(probe, o, "id", "", matching(FACT_ID_PATTERN, FACT_ID_HINT));
  const at = req(probe, o, "at", "", checkLocus);
  return probe.errors.length > 0 || id === undefined || at === undefined ? undefined : { id, at };
}

/** Validates an `x-silica` block. The path prefix defaults to `x-silica`. */
export function validateXSilica(value: unknown, path = "x-silica"): Validation<XSilica> {
  return run(value, path, checkXSilica);
}

/** What `readXSilica` found: the usable part of a block, and everything wrong with the rest. */
export type XSilicaReading =
  | {
      ok: true;
      value: XSilica;
      /** The block names a `store` listing that was invalid, so `value.store` is absent. */
      storeInvalid: boolean;
      /** Entries that are errors only because a `pinned` fact has no pin (see `Fact.unpinned`). */
      unpinned: FactSpec[];
      errors: Issue[];
      warnings: Issue[];
    }
  | { ok: false; errors: Issue[]; warnings: Issue[] };

/** Reads an `x-silica` block leniently (see `readBlock`). Errors do not make it unusable. */
export function readXSilica(value: unknown, path = "x-silica"): XSilicaReading {
  const ctx = new Ctx();
  const unpinned: FactSpec[] = [];
  const xs = readBlock(ctx, value, path, unpinned);
  const common = { errors: ctx.errors, warnings: ctx.warnings };
  if (xs === undefined) return { ok: false, ...common };
  const storeInvalid = isPlainObject(value) && value.store !== undefined && xs.store === undefined;
  return { ok: true, value: xs, storeInvalid, unpinned, ...common };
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
  const level = req(ctx, o, "level", path, enumOf(LEVELS));
  const verified = req(ctx, o, "verified", path, bool);
  const problem = opt(ctx, o, "problem", path, enumOf(PROBLEMS));
  const detail = req(ctx, o, "detail", path, str);
  const source = opt(ctx, o, "source", path, checkVerdictSource);
  const checkedAt = req(ctx, o, "checkedAt", path, datetime);
  const cached = req(ctx, o, "cached", path, bool);
  const missingTerms = opt(
    ctx,
    o,
    "missingTerms",
    path,
    listOf((c, x, p) => str(c, x, p)),
  );
  const liveValue = opt(ctx, o, "liveValue", path, (c, x, p) => str(c, x, p, { allowEmpty: true }));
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
  const rev = opt(ctx, o, "rev", path, str);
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

export function validateAttestRef(value: unknown, path = "ref"): Validation<string> {
  return run(value, path, attestRef);
}

export function validateAttestSaid(value: unknown, path = "said"): Validation<string> {
  return run(value, path, attestSaid);
}

export function validateLocus(value: unknown, path = "at"): Validation<Locus> {
  return run(value, path, checkLocus);
}

export function isLevel(v: unknown): v is Level {
  return isOneOf(LEVELS, v);
}

export function isProblem(v: unknown): v is Problem {
  return isOneOf(PROBLEMS, v);
}
