// Runtime validators for the deployment config (`silica.config.yaml`) and the store config
// (`.silica/config.yaml`). They apply defaults and convert durations to milliseconds.

import { isAllowRuleHost, parseGitRepo } from "../allow.ts";
import {
  type AllowRule,
  ATTRIBUTIONS,
  AUTOMERGES,
  type ChatConfig,
  CONFIRMS,
  type DeploymentConfig,
  type DirectoryEntry,
  GATES,
  type GithubCredentials,
  type GitlabCredentials,
  type HarnessConfig,
  MAX_ATTEST_DAYS,
  type OAuthConfig,
  type StoreConfig,
  type StoreEntry,
  UPSTREAM_WRITERS,
  type UpstreamRepo,
  WRITE_MODES,
} from "../config.ts";
import { conceptIdProblem } from "../fact-key.ts";
import {
  bool,
  branchName,
  type Ctx,
  duration,
  enumOf,
  hasControlChar,
  intIn,
  join,
  knownKeys,
  listOf,
  matching,
  type Obj,
  obj,
  opt,
  reportDuplicates,
  req,
  run,
  section,
  storeId,
  str,
  type Validation,
} from "./kit.ts";
import { checkLocation, checkRelativePath } from "./model.ts";

const REPO_GLOB = /^[A-Za-z0-9_.*-]+(?:\/[A-Za-z0-9_.*-]+){1,20}$/;
const TOKEN_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** An https URL: a host (no credentials) and an optional path; no query, no fragment. */
const ENDPOINT = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s?#]*)?$/;
/** An https URL, or http on a loopback host (a local test issuer): no credentials, query or fragment. */
const OAUTH_URL =
  /^(?:https:\/\/[A-Za-z0-9.-]+|http:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]))(?::\d{1,5})?(?:\/[^\s?#]*)?$/;
const CLAIM_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** Keys that would hold a token's value; tokens are named by environment variable instead. */
const TOKEN_VALUE_KEYS = ["token", "value", "secret"];

export const DEFAULT_MAX_AGE = { file: 0, git: 5 * 60_000, http: 15 * 60_000 } as const;
export const DEFAULT_DEADLINE_MS = 200_000;

/** A rule host the allowlist matcher can match (see `isAllowRuleHost`). */
function host(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path);
  if (s === undefined || isAllowRuleHost(s)) return s;
  return ctx.error(
    path,
    "must be a lowercase host name such as docs.example.com, optionally '*.' first and ':port' (1-65535) last; IP addresses are not allowed",
  );
}
const envName = matching(ENV_NAME, "an environment variable name such as SILICA_TOKEN");

/** An absolute URL path prefix for an http allow rule. */
function pathPrefix(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path, { pattern: /^\//, patternHint: "a path starting with '/'" });
  if (s?.split("/").includes("..")) return ctx.error(path, "must not contain '..'");
  return s;
}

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
  const kind = req(ctx, o, "kind", path, enumOf(["git", "http", "file"]));
  switch (kind) {
    case "git": {
      strictKeys(ctx, o, path, ["kind", "host", "repo", "path"]);
      const h = req(ctx, o, "host", path, host);
      const repo = opt(
        ctx,
        o,
        "repo",
        path,
        matching(REPO_GLOB, "owner/name or group/sub/name, '*' allowed"),
      );
      const p = opt(ctx, o, "path", path, checkRelativePath);
      if (h === undefined || !repo.ok || !p.ok) return undefined;
      const rule: AllowRule = { kind, host: h };
      if (repo.value !== undefined) rule.repo = repo.value;
      if (p.value !== undefined) rule.path = p.value;
      return rule;
    }
    case "http": {
      strictKeys(ctx, o, path, ["kind", "host", "path"]);
      const h = req(ctx, o, "host", path, host);
      const p = opt(ctx, o, "path", path, pathPrefix);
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

/**
 * One `exclude` entry: a relative path of whole segments. A single trailing `/` is allowed and
 * dropped. Dot-segments are refused: dot-directories are never read, and `.silica/config.yaml`
 * can never be excluded.
 */
function checkExcludePath(ctx: Ctx, v: unknown, path: string): string | undefined {
  const given = checkRelativePath(ctx, v, path);
  if (given === undefined) return undefined;
  const entry = given.endsWith("/") ? given.slice(0, -1) : given;
  const segments = entry.split("/");
  if (segments.some((seg) => seg === ""))
    return ctx.error(path, "must not be empty or contain '//'");
  if (segments.some((seg) => seg.startsWith("."))) {
    return ctx.error(
      path,
      "must not contain a segment starting with '.' (such paths are never read)",
    );
  }
  return entry;
}

function checkStoreConfig(ctx: Ctx, v: unknown, path: string): StoreConfig | undefined {
  const o = v === null ? {} : section(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, [
    "format",
    "role",
    "title",
    "sources",
    "write",
    "research",
    "teach",
    "exclude",
  ]);
  const before = ctx.errors.length;

  const format = opt(ctx, o, "format", path, enumOf(["okf", "obsidian"]), "okf");
  const role = opt(ctx, o, "role", path, enumOf(["store", "directory"]), "store");
  const title = opt(ctx, o, "title", path, str);

  const sp = join(path, "sources");
  const so = section(ctx, o.sources, sp);
  let sources: StoreConfig["sources"] | undefined;
  if (so) {
    strictKeys(ctx, so, sp, ["allow", "maxAge", "allowRegexExtractor", "allowAttestedSubmissions"]);
    const allow = opt(ctx, so, "allow", sp, listOf(checkAllowRule), []);
    const ma = join(sp, "maxAge");
    const mo = section(ctx, so.maxAge, ma);
    const maxAge: StoreConfig["sources"]["maxAge"] = { ...DEFAULT_MAX_AGE };
    if (mo) {
      strictKeys(ctx, mo, ma, ["file", "git", "http"]);
      for (const kind of ["file", "git", "http"] as const) {
        maxAge[kind] = opt(ctx, mo, kind, ma, duration, DEFAULT_MAX_AGE[kind]).value;
      }
    }
    sources = {
      allow: allow.value,
      maxAge,
      allowRegexExtractor: opt(ctx, so, "allowRegexExtractor", sp, bool, false).value,
      allowAttestedSubmissions: opt(ctx, so, "allowAttestedSubmissions", sp, bool, false).value,
    };
  }

  const wp = join(path, "write");
  const wo = section(ctx, o.write, wp);
  let write: StoreConfig["write"] | undefined;
  if (wo) {
    strictKeys(ctx, wo, wp, ["mode", "attribution", "confirm", "automerge", "gate", "log"]);
    const mode = opt(ctx, wo, "mode", wp, enumOf(WRITE_MODES));
    const confirm = opt(ctx, wo, "confirm", wp, enumOf(CONFIRMS));
    write = {
      attribution: opt(ctx, wo, "attribution", wp, enumOf(ATTRIBUTIONS), "none").value,
      automerge: opt(ctx, wo, "automerge", wp, enumOf(AUTOMERGES), "derived-only").value,
      gate: opt(ctx, wo, "gate", wp, enumOf(GATES), "manual").value,
      log: opt(ctx, wo, "log", wp, bool, false).value,
    };
    if (mode.value !== undefined) write.mode = mode.value;
    if (confirm.value !== undefined) write.confirm = confirm.value;
  }

  const rp = join(path, "research");
  const ro = section(ctx, o.research, rp);
  let research: StoreConfig["research"] | undefined;
  if (ro) {
    strictKeys(ctx, ro, rp, ["inline"]);
    research = { inline: opt(ctx, ro, "inline", rp, bool, true).value };
  }

  const exclude = opt(ctx, o, "exclude", path, listOf(checkExcludePath), []);

  const tp = join(path, "teach");
  let teach: StoreConfig["teach"] | undefined;
  if (o.teach !== undefined) {
    const to = section(ctx, o.teach, tp);
    if (to) {
      strictKeys(ctx, to, tp, ["folder", "expiresDays"]);
      const folder = opt(ctx, to, "folder", tp, checkTeachFolder);
      const days = opt(ctx, to, "expiresDays", tp, intIn({ min: 1, max: MAX_ATTEST_DAYS }));
      teach = {};
      if (folder.value !== undefined) teach.folder = folder.value;
      if (days.value !== undefined) teach.expiresDays = days.value;
      const excluded = exclude.value.find(
        (e) => folder.value === e || folder.value?.startsWith(`${e}/`),
      );
      if (excluded !== undefined) {
        ctx.error(
          join(tp, "folder"),
          `is excluded (${excluded}), so notes made there would not be read`,
        );
      }
    }
  }

  if (ctx.errors.length > before || !sources || !write || !research) return undefined;
  const out: StoreConfig = {
    format: format.value,
    role: role.value,
    sources,
    write,
    research,
    exclude: exclude.value,
  };
  if (title.value !== undefined) out.title = title.value;
  if (teach !== undefined) out.teach = teach;
  return out;
}

/** `teach.folder`: a concept path (whole segments, no trailing `/`), where notes are made. */
function checkTeachFolder(ctx: Ctx, v: unknown, path: string): string | undefined {
  const given = str(ctx, v, path);
  if (given === undefined) return undefined;
  const folder = given.endsWith("/") ? given.slice(0, -1) : given;
  const problem = conceptIdProblem(folder);
  if (problem !== undefined) return ctx.error(path, `is not a concept path: it ${problem}`);
  if (folder.split("/").some((seg) => seg.startsWith("."))) {
    return ctx.error(
      path,
      "must not contain a segment starting with '.' (such paths are never read)",
    );
  }
  return folder;
}

/** Validates `.silica/config.yaml`. An empty or missing file yields all defaults. */
export function validateStoreConfig(value: unknown, path = ""): Validation<StoreConfig> {
  return run(value, path, checkStoreConfig);
}

export function checkStoreEntry(ctx: Ctx, v: unknown, path: string): StoreEntry | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["id", "path", "remote", "branch", "refresh"]);
  const before = ctx.errors.length;
  const id = req(ctx, o, "id", path, storeId);
  const p = opt(ctx, o, "path", path, str);
  const r = opt(ctx, o, "remote", path, checkLocation);
  const branch = opt(ctx, o, "branch", path, branchName);
  const refresh = opt(ctx, o, "refresh", path, duration);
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

export function checkDirectoryEntry(
  ctx: Ctx,
  v: unknown,
  path: string,
): DirectoryEntry | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["remote", "branch", "autoClone"]);
  const r = req(ctx, o, "remote", path, checkLocation);
  const branch = opt(ctx, o, "branch", path, branchName);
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
  for (const key of TOKEN_VALUE_KEYS) {
    if (key in o) {
      ctx.error(
        join(path, key),
        "tokens must not be written in the config; name an environment variable with 'env'",
      );
    }
  }
  strictKeys(ctx, o, path, ["label", "env", ...TOKEN_VALUE_KEYS]);
  const label = req(ctx, o, "label", path, matching(TOKEN_LABEL, "letters, digits, '.', '_', '-'"));
  const env = req(ctx, o, "env", path, envName);
  if (label === undefined || env === undefined) return undefined;
  return { label, env };
}

function checkOAuth(ctx: Ctx, v: unknown, path: string): OAuthConfig | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["issuer", "resource", "jwksUri", "scopes", "labelClaim"]);
  const url = matching(
    OAUTH_URL,
    "an https URL (http only for localhost), with no query or fragment",
  );
  const issuer = req(ctx, o, "issuer", path, url);
  const resource = req(ctx, o, "resource", path, url);
  const jwksUri = opt(ctx, o, "jwksUri", path, url);
  const scopes = opt(ctx, o, "scopes", path, listOf(matching(SCOPE_TOKEN, "a scope token")), []);
  const labelClaim = opt(ctx, o, "labelClaim", path, matching(CLAIM_NAME, "a claim name"), "sub");
  if (issuer === undefined || resource === undefined) return undefined;
  const out: OAuthConfig = {
    issuer,
    resource,
    scopes: scopes.value,
    labelClaim: labelClaim.value,
  };
  if (jwksUri.value !== undefined) out.jwksUri = jwksUri.value;
  return out;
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

function checkGitlabCredentials(ctx: Ctx, v: unknown, path: string): GitlabCredentials | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["tokenEnv", "hosts"]);
  const tokenEnv = req(ctx, o, "tokenEnv", path, envName);
  const hosts = opt(ctx, o, "hosts", path, listOf(host));
  if (tokenEnv === undefined) return undefined;
  return hosts.value === undefined ? { tokenEnv } : { tokenEnv, hosts: hosts.value };
}

function checkHarness(ctx: Ctx, v: unknown, path: string): HarnessConfig | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["kind", "command", "timeoutMs", "maxBudgetUsd", "maxTurns"]);
  const kind = req(ctx, o, "kind", path, enumOf(["claude-code", "command"]));
  const command = opt(
    ctx,
    o,
    "command",
    path,
    listOf(program),
    kind === "claude-code" ? ["claude"] : [],
  );
  const timeoutMs = opt(ctx, o, "timeoutMs", path, intIn({ min: 1_000, max: 3_600_000 }), 280_000);
  const maxBudgetUsd = opt(ctx, o, "maxBudgetUsd", path, positiveNumber);
  const maxTurns = opt(ctx, o, "maxTurns", path, intIn({ min: 1, max: 1_000 }));
  if (kind === undefined) return undefined;
  if (command.value.length === 0) return ctx.error(join(path, "command"), "must name a program");
  if (kind === "command" && (maxBudgetUsd.value !== undefined || maxTurns.value !== undefined)) {
    return ctx.error(path, "maxBudgetUsd and maxTurns apply only to kind claude-code");
  }
  const out: HarnessConfig = { kind, command: command.value, timeoutMs: timeoutMs.value };
  if (maxBudgetUsd.value !== undefined) out.maxBudgetUsd = maxBudgetUsd.value;
  if (maxTurns.value !== undefined) out.maxTurns = maxTurns.value;
  return out;
}

/** An `https` URL without credentials, a query or a fragment, for an API or search endpoint. */
function endpoint(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path);
  if (s === undefined) return undefined;
  if (!ENDPOINT.test(s) || hasControlChar(s)) {
    return ctx.error(path, "must be an https URL without credentials, query or fragment");
  }
  return s;
}

function checkChat(ctx: Ctx, v: unknown, path: string): ChatConfig | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, [
    "api",
    "model",
    "baseUrl",
    "apiKeyEnv",
    "maxSteps",
    "maxTokens",
    "maxTotalTokens",
    "timeoutMs",
    "search",
  ]);
  const api = req(ctx, o, "api", path, enumOf(["anthropic", "openai"]));
  const model = req(ctx, o, "model", path, program);
  const baseUrl = opt(ctx, o, "baseUrl", path, endpoint);
  const apiKeyEnv = opt(ctx, o, "apiKeyEnv", path, envName);
  const maxSteps = opt(ctx, o, "maxSteps", path, intIn({ min: 1, max: 50 }), 8);
  const maxTokens = opt(ctx, o, "maxTokens", path, intIn({ min: 256, max: 128_000 }), 4_096);
  const maxTotalTokens = opt(
    ctx,
    o,
    "maxTotalTokens",
    path,
    intIn({ min: 1_000, max: 10_000_000 }),
    100_000,
  );
  const timeoutMs = opt(ctx, o, "timeoutMs", path, intIn({ min: 1_000, max: 3_600_000 }), 180_000);
  const search = opt(ctx, o, "search", path, checkSearch);
  if (api === undefined || model === undefined) return undefined;
  if (api === "anthropic" && apiKeyEnv.value === undefined) {
    return ctx.error(join(path, "apiKeyEnv"), "is required when api is anthropic");
  }
  const out: ChatConfig = {
    api,
    model,
    maxSteps: maxSteps.value,
    maxTokens: maxTokens.value,
    maxTotalTokens: maxTotalTokens.value,
    timeoutMs: timeoutMs.value,
  };
  if (baseUrl.value !== undefined) out.baseUrl = baseUrl.value;
  if (apiKeyEnv.value !== undefined) out.apiKeyEnv = apiKeyEnv.value;
  if (search.value !== undefined) out.search = search.value;
  return out;
}

function checkSearch(ctx: Ctx, v: unknown, path: string): ChatConfig["search"] | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["url", "apiKeyEnv"]);
  const url = req(ctx, o, "url", path, endpoint);
  const apiKeyEnv = opt(ctx, o, "apiKeyEnv", path, envName);
  if (url === undefined) return undefined;
  return apiKeyEnv.value === undefined ? { url } : { url, apiKeyEnv: apiKeyEnv.value };
}

/** One word of a command line: not empty, no control characters. */
function program(ctx: Ctx, v: unknown, path: string): string | undefined {
  const s = str(ctx, v, path);
  if (s === undefined) return undefined;
  if (hasControlChar(s)) return ctx.error(path, "must not contain control characters");
  return s;
}

function positiveNumber(ctx: Ctx, v: unknown, path: string): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1_000) {
    return ctx.error(path, "must be a number above 0 and at most 1000");
  }
  return v;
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
    "upstream",
  ]);
  const before = ctx.errors.length;

  const stores = opt(ctx, o, "stores", path, listOf(checkStoreEntry), []);
  reportDuplicates(ctx, stores.value, join(path, "stores"), "id", "store id");
  const directories = opt(ctx, o, "directories", path, listOf(checkDirectoryEntry), []);
  const state = opt(ctx, o, "state", path, str);

  const sp = join(path, "server");
  const so = section(ctx, o.server, sp);
  let server: DeploymentConfig["server"] | undefined;
  if (so) {
    strictKeys(ctx, so, sp, ["bind", "port", "tokens", "oauth"]);
    const bind = opt(ctx, so, "bind", sp, str, "127.0.0.1");
    const port = opt(ctx, so, "port", sp, intIn({ min: 1, max: 65535 }), 8787);
    const tokens = opt(ctx, so, "tokens", sp, listOf(checkToken), []);
    reportDuplicates(ctx, tokens.value, join(sp, "tokens"), "label", "token label");
    const oauth = opt(ctx, so, "oauth", sp, checkOAuth);
    server = { bind: bind.value, port: port.value, tokens: tokens.value };
    if (oauth.value !== undefined) server.oauth = oauth.value;
  }

  let egress: DeploymentConfig["egress"];
  if (o.egress !== undefined) {
    const ep = join(path, "egress");
    const eo = obj(ctx, o.egress, ep);
    if (eo) {
      strictKeys(ctx, eo, ep, ["allow"]);
      egress = { allow: opt(ctx, eo, "allow", ep, listOf(checkAllowRule), []).value };
    }
  }

  const cp = join(path, "credentials");
  const co = section(ctx, o.credentials, cp);
  const credentials: DeploymentConfig["credentials"] = {};
  if (co) {
    strictKeys(ctx, co, cp, ["github", "gitlab"]);
    const github = opt(ctx, co, "github", cp, checkGithubCredentials);
    if (github.value !== undefined) credentials.github = github.value;
    const gitlab = opt(ctx, co, "gitlab", cp, checkGitlabCredentials);
    if (gitlab.value !== undefined) credentials.gitlab = gitlab.value;
  }

  const rp = join(path, "research");
  const ro = section(ctx, o.research, rp);
  let research: DeploymentConfig["research"] | undefined;
  if (ro) {
    strictKeys(ctx, ro, rp, ["adapter", "harness", "chat"]);
    research = {
      adapter: opt(ctx, ro, "adapter", rp, enumOf(["none", "harness", "chat"]), "none").value,
    };
    const harness = opt(ctx, ro, "harness", rp, checkHarness);
    if (harness.value !== undefined) research.harness = harness.value;
    if (research.adapter === "harness" && ro.harness === undefined) {
      ctx.error(join(rp, "harness"), "is required when adapter is harness");
    }
    const chat = opt(ctx, ro, "chat", rp, checkChat);
    if (chat.value !== undefined) research.chat = chat.value;
    if (research.adapter === "chat" && ro.chat === undefined) {
      ctx.error(join(rp, "chat"), "is required when adapter is chat");
    }
  }

  const deadlineMs = opt(
    ctx,
    o,
    "deadlineMs",
    path,
    intIn({ min: 1_000, max: 3_600_000 }),
    DEFAULT_DEADLINE_MS,
  );

  let upstream: DeploymentConfig["upstream"];
  if (o.upstream !== undefined) {
    const up = join(path, "upstream");
    const uo = obj(ctx, o.upstream, up);
    if (uo) {
      strictKeys(ctx, uo, up, ["repos"]);
      const repos = req(ctx, uo, "repos", up, listOf(checkUpstreamRepo));
      if (repos !== undefined) {
        reportDuplicates(ctx, repos, join(up, "repos"), "repo", "repository");
        upstream = { repos };
      }
    }
  }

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
  if (upstream !== undefined) out.upstream = upstream;
  return out;
}

/** An https repository URL: a host and at least two path segments, nothing else. */
const UPSTREAM_URL =
  /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

function checkUpstreamRepo(ctx: Ctx, v: unknown, path: string): UpstreamRepo | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  strictKeys(ctx, o, path, ["repo", "writer", "checkout", "base"]);
  const before = ctx.errors.length;
  const repo = req(ctx, o, "repo", path, str);
  // The git fetcher reads https remotes only, and the file is read before anything is proposed.
  if (repo !== undefined && (!UPSTREAM_URL.test(repo) || parseGitRepo(repo) === undefined)) {
    ctx.error(
      join(path, "repo"),
      "must be the repository's https URL, without credentials, a query or a fragment",
    );
  }
  const writer = req(ctx, o, "writer", path, enumOf(UPSTREAM_WRITERS));
  const checkout = opt(ctx, o, "checkout", path, str);
  const base = opt(ctx, o, "base", path, branchName);
  if (writer === "local-git" && checkout.value === undefined) {
    ctx.error(join(path, "checkout"), "is required with the local-git writer");
  }
  if (writer !== undefined && writer !== "local-git" && checkout.value !== undefined) {
    ctx.error(join(path, "checkout"), "goes only with the local-git writer");
  }
  if (
    writer === "github" &&
    repo !== undefined &&
    !/^https:\/\/github\.com\/[^/]+\/[^/]+$/i.test(repo)
  ) {
    ctx.error(
      join(path, "repo"),
      "must be a github.com repository (owner/name) with the github writer",
    );
  }
  if (repo === undefined || writer === undefined || ctx.errors.length > before) return undefined;
  const out: UpstreamRepo = { repo, writer };
  if (checkout.value !== undefined) out.checkout = checkout.value;
  if (base.value !== undefined) out.base = base.value;
  return out;
}

/** Validates `silica.config.yaml`. */
export function validateDeploymentConfig(value: unknown, path = ""): Validation<DeploymentConfig> {
  return run(value, path, checkDeploymentConfig);
}
