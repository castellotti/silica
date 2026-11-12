// Runtime validators for the deployment config (`silica.config.yaml`) and the store config
// (`.silica/config.yaml`). They apply defaults and convert durations to milliseconds.

import type {
  AllowRule,
  DeploymentConfig,
  DirectoryEntry,
  GithubCredentials,
  StoreConfig,
  StoreEntry,
} from "../config.ts";
import {
  bool,
  type Ctx,
  duration,
  int,
  join,
  knownKeys,
  list,
  type Obj,
  obj,
  oneOf,
  opt,
  req,
  run,
  str,
  type Validation,
} from "./kit.ts";
import { checkLocation, checkRelativePath } from "./model.ts";

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const REPO_GLOB = /^[A-Za-z0-9_.*-]+\/[A-Za-z0-9_.*-]+$/;
const STORE_ID = /^[a-z0-9][a-z0-9-]*$/;
const TOKEN_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

export const DEFAULT_MAX_AGE = { file: 0, git: 5 * 60_000, http: 15 * 60_000 } as const;
export const DEFAULT_DEADLINE_MS = 200_000;

function host(ctx: Ctx, v: unknown, path: string): string | undefined {
  return str(ctx, v, path, {
    pattern: HOST,
    patternHint: "a lowercase host name such as docs.example.com",
  });
}

function envName(ctx: Ctx, v: unknown, path: string): string | undefined {
  return str(ctx, v, path, {
    pattern: ENV_NAME,
    patternHint: "an environment variable name such as SILICA_TOKEN",
  });
}

const remote = checkLocation;

/**
 * Config files are operator-controlled and security-relevant: a misspelled key must not
 * silently fall back to a default (e.g. `egres` meaning "no egress bound"), so unknown keys
 * are errors here, unlike inside `x-silica`.
 */
function strictKeys(ctx: Ctx, o: Obj, path: string, known: readonly string[]): void {
  knownKeys(ctx, o, path, known, "error");
}

export function checkAllowRule(ctx: Ctx, v: unknown, path: string): AllowRule | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const kind = req(ctx, o, "kind", path, (c, x, p) =>
    oneOf(c, x, p, ["git", "http", "file"] as const),
  );
  const pathPrefix = (c: Ctx, x: unknown, p: string) => {
    const s = str(c, x, p, { pattern: /^\//, patternHint: "a path starting with '/'" });
    if (s?.split("/").includes("..")) return c.error(p, "must not contain '..'");
    return s;
  };
  switch (kind) {
    case "git": {
      strictKeys(ctx, o, path, ["kind", "host", "repo", "path"]);
      const h = req(ctx, o, "host", path, host);
      const repo = opt(
        ctx,
        o,
        "repo",
        path,
        (c, x, p) => str(c, x, p, { pattern: REPO_GLOB, patternHint: "owner/name, '*' allowed" }),
        undefined,
      );
      const p = opt(ctx, o, "path", path, checkRelativePath, undefined);
      if (h === undefined || !repo.ok || !p.ok) return undefined;
      const rule: AllowRule = { kind, host: h };
      if (repo.value !== undefined) rule.repo = repo.value;
      if (p.value !== undefined) rule.path = p.value;
      return rule;
    }
    case "http": {
      strictKeys(ctx, o, path, ["kind", "host", "path"]);
      const h = req(ctx, o, "host", path, host);
      const p = opt(ctx, o, "path", path, pathPrefix, undefined);
      if (h === undefined || !p.ok) return undefined;
      return p.value === undefined ? { kind, host: h } : { kind, host: h, path: p.value };
    }
    case "file": {
      strictKeys(ctx, o, path, ["kind", "path"]);
      const p = req(ctx, o, "path", path, str);
      return p === undefined ? undefined : { kind, path: p };
    }
    default:
      return undefined;
  }
}

function checkStoreConfig(ctx: Ctx, v: unknown, path: string): StoreConfig | undefined {
  const o = v === undefined || v === null ? {} : obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["format", "role", "title", "sources", "write", "research"]);
  const before = ctx.errors.length;

  const format = opt(
    ctx,
    o,
    "format",
    path,
    (c, x, p) => oneOf(c, x, p, ["okf", "obsidian"] as const),
    "okf",
  );
  const role = opt(
    ctx,
    o,
    "role",
    path,
    (c, x, p) => oneOf(c, x, p, ["store", "directory"] as const),
    "store",
  );
  const title = opt(ctx, o, "title", path, str, undefined);

  const sp = join(path, "sources");
  const so = o.sources === undefined ? {} : obj(ctx, o.sources, sp);
  const ma = join(sp, "maxAge");
  let sources: StoreConfig["sources"] | undefined;
  if (so) {
    strictKeys(ctx, so, sp, ["allow", "maxAge", "allowRegexExtractor", "allowAttestedSubmissions"]);
    const allow = opt(ctx, so, "allow", sp, (c, x, p) => list(c, x, p, checkAllowRule), []);
    const mo = so.maxAge === undefined ? {} : obj(ctx, so.maxAge, ma);
    const maxAge: StoreConfig["sources"]["maxAge"] = { ...DEFAULT_MAX_AGE };
    if (mo) {
      strictKeys(ctx, mo, ma, ["file", "git", "http"]);
      for (const kind of ["file", "git", "http"] as const) {
        const d = opt(ctx, mo, kind, ma, duration, DEFAULT_MAX_AGE[kind]);
        maxAge[kind] = d.value;
      }
    }
    const regex = opt(ctx, so, "allowRegexExtractor", sp, bool, false);
    const attested = opt(ctx, so, "allowAttestedSubmissions", sp, bool, false);
    sources = {
      allow: allow.value,
      maxAge,
      allowRegexExtractor: regex.value,
      allowAttestedSubmissions: attested.value,
    };
  }

  const wp = join(path, "write");
  const wo = o.write === undefined ? {} : obj(ctx, o.write, wp);
  let write: StoreConfig["write"] | undefined;
  if (wo) {
    strictKeys(ctx, wo, wp, ["mode", "attribution", "confirm", "automerge", "gate"]);
    const mode = opt(
      ctx,
      wo,
      "mode",
      wp,
      (c, x, p) => oneOf(c, x, p, ["bot", "local", "recipe", "disabled"] as const),
      undefined,
    );
    const attribution = opt(
      ctx,
      wo,
      "attribution",
      wp,
      (c, x, p) => oneOf(c, x, p, ["none", "credit"] as const),
      "none",
    );
    const confirm = opt(
      ctx,
      wo,
      "confirm",
      wp,
      (c, x, p) => oneOf(c, x, p, ["never", "interactive"] as const),
      undefined,
    );
    const automerge = opt(
      ctx,
      wo,
      "automerge",
      wp,
      (c, x, p) => oneOf(c, x, p, ["derived-only", "never"] as const),
      "derived-only",
    );
    const gate = opt(
      ctx,
      wo,
      "gate",
      wp,
      (c, x, p) => oneOf(c, x, p, ["manual", "reviewer", "ci"] as const),
      "manual",
    );
    write = { attribution: attribution.value, automerge: automerge.value, gate: gate.value };
    if (mode.value !== undefined) write.mode = mode.value;
    if (confirm.value !== undefined) write.confirm = confirm.value;
  }

  const rp = join(path, "research");
  const ro = o.research === undefined ? {} : obj(ctx, o.research, rp);
  let research: StoreConfig["research"] | undefined;
  if (ro) {
    strictKeys(ctx, ro, rp, ["inline"]);
    research = { inline: opt(ctx, ro, "inline", rp, bool, true).value };
  }

  if (ctx.errors.length > before || !sources || !write || !research) return undefined;
  const out: StoreConfig = { format: format.value, role: role.value, sources, write, research };
  if (title.value !== undefined) out.title = title.value;
  return out;
}

/** Validates `.silica/config.yaml`. An empty or missing file yields all defaults. */
export function validateStoreConfig(value: unknown, path = ""): Validation<StoreConfig> {
  return run(value, path, checkStoreConfig);
}

function checkStoreEntry(ctx: Ctx, v: unknown, path: string): StoreEntry | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["id", "path", "remote", "branch", "refresh"]);
  const before = ctx.errors.length;
  const id = req(ctx, o, "id", path, (c, x, p) =>
    str(c, x, p, { pattern: STORE_ID, patternHint: "lowercase letters, digits and '-'" }),
  );
  const p = opt(ctx, o, "path", path, str, undefined);
  const r = opt(ctx, o, "remote", path, remote, undefined);
  const branch = opt(ctx, o, "branch", path, str, undefined);
  const refresh = opt(ctx, o, "refresh", path, duration, undefined);
  if (id === undefined || ctx.errors.length > before) return undefined;
  if (p.value === undefined && r.value === undefined)
    return ctx.error(path, "needs a path or a remote");
  const out: StoreEntry = { id };
  if (p.value !== undefined) out.path = p.value;
  if (r.value !== undefined) out.remote = r.value;
  if (branch.value !== undefined) out.branch = branch.value;
  if (refresh.value !== undefined) out.refresh = refresh.value;
  return out;
}

function checkDirectoryEntry(ctx: Ctx, v: unknown, path: string): DirectoryEntry | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["remote", "branch", "autoClone"]);
  const r = req(ctx, o, "remote", path, remote);
  const branch = opt(ctx, o, "branch", path, str, undefined);
  const autoClone = opt(ctx, o, "autoClone", path, bool, false);
  if (r === undefined || !branch.ok || !autoClone.ok) return undefined;
  const out: DirectoryEntry = { remote: r, autoClone: autoClone.value };
  if (branch.value !== undefined) out.branch = branch.value;
  return out;
}

function checkToken(
  ctx: Ctx,
  v: unknown,
  path: string,
): { label: string; env: string } | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  for (const key of ["token", "value", "secret"]) {
    if (key in o) {
      ctx.error(
        join(path, key),
        "tokens must not be written in the config; name an environment variable with 'env'",
      );
    }
  }
  strictKeys(ctx, o, path, ["label", "env", "token", "value", "secret"]);
  const label = req(ctx, o, "label", path, (c, x, p) =>
    str(c, x, p, { pattern: TOKEN_LABEL, patternHint: "letters, digits, '.', '_', '-'" }),
  );
  const env = req(ctx, o, "env", path, envName);
  if (label === undefined || env === undefined) return undefined;
  return { label, env };
}

function checkGithubCredentials(ctx: Ctx, v: unknown, path: string): GithubCredentials | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["tokenEnv", "app"]);
  if ("tokenEnv" in o === "app" in o)
    return ctx.error(path, "needs exactly one of tokenEnv or app");
  if ("tokenEnv" in o) {
    const tokenEnv = envName(ctx, o.tokenEnv, join(path, "tokenEnv"));
    return tokenEnv === undefined ? undefined : { tokenEnv };
  }
  const ap = join(path, "app");
  const a = obj(ctx, o.app, ap);
  if (!a) return undefined;
  strictKeys(ctx, a, ap, ["idEnv", "keyEnv", "installationEnv"]);
  const idEnv = req(ctx, a, "idEnv", ap, envName);
  const keyEnv = req(ctx, a, "keyEnv", ap, envName);
  const installationEnv = req(ctx, a, "installationEnv", ap, envName);
  if (idEnv === undefined || keyEnv === undefined || installationEnv === undefined)
    return undefined;
  return { app: { idEnv, keyEnv, installationEnv } };
}

function checkDeploymentConfig(ctx: Ctx, v: unknown, path: string): DeploymentConfig | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, [
    "stores",
    "directories",
    "state",
    "server",
    "egress",
    "credentials",
    "research",
    "deadlineMs",
  ]);
  const before = ctx.errors.length;

  const stores = opt(ctx, o, "stores", path, (c, x, p) => list(c, x, p, checkStoreEntry), []);
  const ids = new Set<string>();
  stores.value.forEach((s, i) => {
    if (ids.has(s.id))
      ctx.error(
        join(join(join(path, "stores"), i), "id"),
        `duplicate store id ${JSON.stringify(s.id)}`,
      );
    ids.add(s.id);
  });
  const directories = opt(
    ctx,
    o,
    "directories",
    path,
    (c, x, p) => list(c, x, p, checkDirectoryEntry),
    [],
  );
  const state = opt(ctx, o, "state", path, str, undefined);

  const sp = join(path, "server");
  const so = o.server === undefined ? {} : obj(ctx, o.server, sp);
  let server: DeploymentConfig["server"] | undefined;
  if (so) {
    strictKeys(ctx, so, sp, ["bind", "port", "tokens"]);
    const bind = opt(ctx, so, "bind", sp, str, "127.0.0.1");
    const port = opt(ctx, so, "port", sp, (c, x, p) => int(c, x, p, { min: 1, max: 65535 }), 8787);
    const tokens = opt(ctx, so, "tokens", sp, (c, x, p) => list(c, x, p, checkToken), []);
    const labels = new Set<string>();
    tokens.value.forEach((t, i) => {
      if (labels.has(t.label)) {
        ctx.error(
          join(join(join(sp, "tokens"), i), "label"),
          `duplicate token label ${JSON.stringify(t.label)}`,
        );
      }
      labels.add(t.label);
    });
    server = { bind: bind.value, port: port.value, tokens: tokens.value };
  }

  let egress: DeploymentConfig["egress"];
  if (o.egress !== undefined) {
    const ep = join(path, "egress");
    const eo = obj(ctx, o.egress, ep);
    if (eo) {
      strictKeys(ctx, eo, ep, ["allow"]);
      egress = {
        allow: opt(ctx, eo, "allow", ep, (c, x, p) => list(c, x, p, checkAllowRule), []).value,
      };
    }
  }

  const cp = join(path, "credentials");
  const co = o.credentials === undefined ? {} : obj(ctx, o.credentials, cp);
  const credentials: DeploymentConfig["credentials"] = {};
  if (co) {
    strictKeys(ctx, co, cp, ["github"]);
    const github = opt(ctx, co, "github", cp, checkGithubCredentials, undefined);
    if (github.value !== undefined) credentials.github = github.value;
  }

  const rp = join(path, "research");
  const ro = o.research === undefined ? {} : obj(ctx, o.research, rp);
  let research: DeploymentConfig["research"] | undefined;
  if (ro) {
    strictKeys(ctx, ro, rp, ["adapter"]);
    const adapter = opt(
      ctx,
      ro,
      "adapter",
      rp,
      (c, x, p) => oneOf(c, x, p, ["none", "harness", "chat"] as const),
      "none",
    );
    research = { adapter: adapter.value };
  }

  const deadlineMs = opt(
    ctx,
    o,
    "deadlineMs",
    path,
    (c, x, p) => int(c, x, p, { min: 1_000, max: 3_600_000 }),
    DEFAULT_DEADLINE_MS,
  );

  if (ctx.errors.length > before || !server || !research) return undefined;
  const out: DeploymentConfig = {
    stores: stores.value,
    directories: directories.value,
    server,
    credentials,
    research,
    deadlineMs: deadlineMs.value,
  };
  if (state.value !== undefined) out.state = state.value;
  if (egress !== undefined) out.egress = egress;
  return out;
}

/** Validates `silica.config.yaml`. */
export function validateDeploymentConfig(value: unknown, path = ""): Validation<DeploymentConfig> {
  return run(value, path, checkDeploymentConfig);
}
