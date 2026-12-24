// Source allowlists: whether a source recipe is permitted by a list of allow rules.
// Matching is lexical and fails closed: a recipe that cannot be parsed, or that uses a form the
// rules cannot describe (user info, an IP literal, encoded separators under a path rule), is never
// allowed. This is not an SSRF guard; fetchers still check resolved addresses.

import type { AllowRule } from "./config.ts";
import type { SourceRecipe } from "./model.ts";
import { hasControlChar } from "./validate/kit.ts";

/**
 * Whether a source is permitted: the store allowlist must allow it and, when the deployment sets
 * `egress`, so must the deployment's list. Attested sources are never fetched and are not
 * permitted here.
 */
export function isSourcePermitted(
  recipe: SourceRecipe,
  storeAllow: readonly AllowRule[],
  egressAllow?: readonly AllowRule[],
): boolean {
  return (
    isAllowedBy(recipe, storeAllow) &&
    (egressAllow === undefined || isAllowedBy(recipe, egressAllow))
  );
}

/** Whether at least one rule permits the recipe. */
export function isAllowedBy(recipe: SourceRecipe, rules: readonly AllowRule[]): boolean {
  switch (recipe.kind) {
    case "git": {
      const repo = parseGitRepo(recipe.repo);
      const path = splitRelativePath(recipe.path);
      if (!repo || !path) return false;
      return rules.some(
        (r) =>
          r.kind === "git" &&
          hostMatches(r.host, repo.host, repo.port, repo.defaultPort) &&
          (r.repo === undefined || repoMatches(r.repo, repo.segments)) &&
          (r.path === undefined || segmentsUnder(path, splitRelativePath(r.path))),
      );
    }
    case "http": {
      const url = parseHttpsUrl(recipe.url);
      if (!url) return false;
      return rules.some(
        (r) =>
          r.kind === "http" &&
          hostMatches(r.host, url.host, url.port, "443") &&
          (r.path === undefined || urlPathUnder(url.path, r.path)),
      );
    }
    case "file": {
      const path = splitFilePath(recipe.path);
      if (!path) return false;
      return rules.some((r) => {
        if (r.kind !== "file") return false;
        const rule = splitFilePath(r.path);
        return rule !== undefined && rule.absolute === path.absolute && segmentsUnder(path, rule);
      });
    }
    default:
      return false;
  }
}

// --- hosts --------------------------------------------------------------------------------------

/** A lowercase DNS name: letters, digits and hyphens in dot-separated labels. No IP literals. */
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const PORT = /^[0-9]{1,5}$/;
/** WHATWG URL parsers read a host whose last label is a number as an IPv4 address. */
const NUMERIC_LABEL = /(?:^|\.)(?:0x[0-9a-f]*|[0-9]+)$/;
const MAX_HOST = 253;

/**
 * Rule host `example.com` matches exactly that host; `*.example.com` matches any subdomain but not
 * `example.com` itself. A rule without a port matches only the default port; a rule with a port
 * matches only that port.
 */
function hostMatches(
  ruleHost: string,
  host: string,
  port: string | undefined,
  defaultPort: string,
): boolean {
  const colon = ruleHost.lastIndexOf(":");
  const ruleName = colon === -1 ? ruleHost : ruleHost.slice(0, colon);
  const rulePort = colon === -1 ? undefined : normalisePort(ruleHost.slice(colon + 1), defaultPort);
  if (rulePort === null || rulePort !== port) return false;
  if (ruleName.startsWith("*.")) {
    const suffix = ruleName.slice(1); // ".example.com"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === ruleName;
}

/**
 * Whether an allow-rule host is one the matcher can match: a lowercase DNS name, optionally
 * prefixed by `*.`, not an IP address, with an optional port from 1 to 65535.
 */
export function isAllowRuleHost(ruleHost: string): boolean {
  const colon = ruleHost.lastIndexOf(":");
  const name = colon === -1 ? ruleHost : ruleHost.slice(0, colon);
  const bare = name.startsWith("*.") ? name.slice(2) : name;
  if (bare !== bare.toLowerCase() || !isHostName(bare)) return false;
  return colon === -1 || normalisePort(ruleHost.slice(colon + 1), "") !== null;
}

function isHostName(host: string): boolean {
  return host.length <= MAX_HOST && HOST_NAME.test(host) && !NUMERIC_LABEL.test(host);
}

/** Splits `host[:port]`, lowercasing the host. Undefined for anything but a plain DNS name. */
function parseAuthority(
  authority: string,
  defaultPort: string,
): { host: string; port: string | undefined } | undefined {
  const colon = authority.indexOf(":");
  const host = (colon === -1 ? authority : authority.slice(0, colon)).toLowerCase();
  if (!isHostName(host)) return undefined;
  const port = colon === -1 ? undefined : normalisePort(authority.slice(colon + 1), defaultPort);
  if (port === null) return undefined;
  return { host, port };
}

/** A port without leading zeros, undefined for the default port, null if not 1–65535. */
function normalisePort(text: string, defaultPort: string): string | undefined | null {
  if (!PORT.test(text)) return null;
  const n = Number(text);
  if (n < 1 || n > 65535) return null;
  return String(n) === defaultPort ? undefined : String(n);
}

// --- git ----------------------------------------------------------------------------------------

interface GitRepo {
  host: string;
  port: string | undefined;
  /** 443 for https, 22 for ssh. */
  defaultPort: string;
  /** Path segments: `owner/name`, or `group/subgroup/…/name` on forges with nested groups. */
  segments: string[];
}

/** Most path segments in a repository path (GitLab allows 20 levels of groups). */
const MAX_REPO_SEGMENTS = 21;

/** No leading `-`: a fetcher passing the name to `git` must not see an option. */
const REPO_SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
const SCP_LIKE = /^(?:([A-Za-z0-9._-]+)@)?([^/:@]+):(?!\/)(.*)$/;

/**
 * Parses a git remote of the form `https://host/owner/name[.git]`, `ssh://[user@]host/owner/name`
 * or `[user@]host:owner/name`. Only a user name (no password) is accepted, and only over ssh.
 * Nested groups (`group/sub/name`) are kept as further segments. A trailing `.git` is dropped.
 */
export function parseGitRepo(remote: string): GitRepo | undefined {
  let authority: string;
  let rest: string;
  let defaultPort: string;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(remote);
  if (scheme) {
    const s = (scheme[1] ?? "").toLowerCase();
    if (s !== "https" && s !== "ssh" && s !== "git+ssh") return undefined;
    defaultPort = s === "https" ? "443" : "22";
    const after = remote.slice(scheme[0].length);
    const slash = after.indexOf("/");
    if (slash === -1) return undefined;
    authority = after.slice(0, slash);
    rest = after.slice(slash + 1);
    const at = authority.lastIndexOf("@");
    if (at !== -1) {
      if (s === "https" || !/^[A-Za-z0-9._-]+$/.test(authority.slice(0, at))) return undefined;
      authority = authority.slice(at + 1);
    }
  } else {
    const scp = SCP_LIKE.exec(remote);
    if (!scp) return undefined;
    authority = scp[2] ?? "";
    rest = scp[3] ?? "";
    defaultPort = "22";
    if (authority.includes(":")) return undefined;
  }
  const parsed = parseAuthority(authority, defaultPort);
  if (!parsed) return undefined;
  const segments = rest.replace(/\/$/, "").split("/");
  if (segments.length < 2 || segments.length > MAX_REPO_SEGMENTS) return undefined;
  segments[segments.length - 1] = (segments.at(-1) ?? "").replace(/\.git$/, "");
  if (segments.some((s) => !REPO_SEGMENT.test(s) || s === "." || s === "..")) return undefined;
  return { ...parsed, defaultPort, segments };
}

/**
 * The host name a recipe points at (lowercase, no port), for telling a person which host an
 * allowlist would need. `undefined` for a file, an attested source, or an address that does not
 * parse.
 */
export function sourceHost(recipe: SourceRecipe): string | undefined {
  let host: string | undefined;
  if (recipe.kind === "http") host = parseHttpsUrl(recipe.url)?.host;
  else if (recipe.kind === "git") host = parseGitRepo(recipe.repo)?.host;
  host = host?.toLowerCase();
  return host !== undefined && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host)
    ? host
    : undefined;
}

/**
 * Repository glob, one pattern per path segment (`owner/*`, `group/sub/*`): `*` matches any run of
 * characters within one segment, and the segment counts must be equal. Case-sensitive.
 */
function repoMatches(glob: string, segments: readonly string[]): boolean {
  const parts = glob.split("/");
  if (parts.length !== segments.length) return false;
  parts[parts.length - 1] = (parts.at(-1) ?? "").replace(/\.git$/, "");
  return parts.every((part, i) => wildcard(part, segments[i] ?? ""));
}

/** Matches `text` against a pattern where `*` matches any run of characters; O(n·m), no regex. */
function wildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

// --- paths --------------------------------------------------------------------------------------

interface Segments {
  absolute: boolean;
  segments: string[];
}

/** A repository-relative path as segments; undefined if it is absolute or has `..`, `.` or `\`. */
function splitRelativePath(path: string): Segments | undefined {
  const s = splitFilePath(path);
  return s && !s.absolute ? s : undefined;
}

/**
 * Splits a file path into segments, dropping empty and `.` segments and a trailing `/`.
 * Undefined if it contains `..`, `\`, a control character or a drive letter, or is empty.
 */
function splitFilePath(path: string): Segments | undefined {
  if (path === "" || path.includes("\\") || hasControlChar(path, true) || /^[A-Za-z]:/.test(path)) {
    return undefined;
  }
  const absolute = path.startsWith("/");
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) return undefined;
  return { absolute, segments };
}

/** Whether `path` is `prefix` or inside it, comparing whole segments. */
function segmentsUnder(path: Segments, prefix: Segments | undefined): boolean {
  if (!prefix || prefix.segments.length > path.segments.length) return false;
  return prefix.segments.every((s, i) => s === path.segments[i]);
}

// --- https URLs ---------------------------------------------------------------------------------

/** Parses an `https://host[:port]/path?query#fragment` URL. No user info. */
export function parseHttpsUrl(
  url: string,
): { host: string; port: string | undefined; path: string } | undefined {
  const scheme = /^https:\/\//i.exec(url);
  if (!scheme || hasControlChar(url)) return undefined;
  const after = url.slice(scheme[0].length);
  const end = after.search(/[/?#]/);
  const authority = end === -1 ? after : after.slice(0, end);
  const parsed = parseAuthority(authority, "443");
  if (!parsed) return undefined;
  const rest = end === -1 ? "" : after.slice(end);
  const pathEnd = rest.search(/[?#]/);
  const path = pathEnd === -1 ? rest : rest.slice(0, pathEnd);
  return { ...parsed, path: path === "" ? "/" : path };
}

/** Encoded `.`, `/` or `\`: they could step outside a path prefix after decoding. */
const ENCODED_SEPARATOR = /%(?:2e|2f|5c)/i;

/** Whether a URL path can lie under a path rule: no `\\`, `;`, dot segments or encoded separators. */
export function urlPathPlain(path: string): boolean {
  if (/[\\;]/.test(path) || ENCODED_SEPARATOR.test(path)) return false;
  return !path.split("/").some((s) => s === "." || s === "..");
}

/**
 * Whether a URL path lies under an allow-rule path prefix, by whole segments. Under a path rule,
 * URL paths with `\`, `;` (path parameters: some servers resolve `..;` as `..`), dot segments or
 * encoded separators are refused.
 */
function urlPathUnder(path: string, prefix: string): boolean {
  if (!urlPathPlain(path)) return false;
  const base = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return path === base || path.startsWith(`${base}/`);
}
