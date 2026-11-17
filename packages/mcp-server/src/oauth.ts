// Silica as an OAuth 2.1 resource server (MCP authorization spec, revision 2026-07-28). It checks
// bearer JWTs from one configured issuer and publishes RFC 9728 protected-resource metadata so a
// client can find that issuer. It issues no token and holds no secret: the keys come from the
// issuer's JWKS. A token's audience must be this server (RFC 8707); nothing else is accepted.

import { createHash } from "node:crypto";
import type { OAuthConfig } from "@castellotti/core";
import {
  createRemoteJWKSet,
  customFetch,
  decodeProtectedHeader,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";

export type { OAuthConfig } from "@castellotti/core";

/** Signature algorithms accepted: asymmetric only, so a shared secret can never stand in for a key. */
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
];
/** Clock skew allowed on `exp` and `nbf`, in seconds. */
const CLOCK_TOLERANCE = 30;
const DISCOVERY_TIMEOUT_MS = 5_000;
const MAX_LABEL = 64;
const MAX_DISCOVERY = 64 * 1024;
/** How long a failure to get the keys is remembered, so a down issuer is not asked on every call. */
const RETRY_AFTER_MS = 10_000;
const LOOPBACK = /^(localhost|\[::1\]|127(?:\.\d{1,3}){3})$/;
/** Token types accepted: an access token (RFC 9068) or an unmarked JWT. An ID token names itself. */
const TOKEN_TYPES = new Set(["jwt", "at+jwt", "application/at+jwt"]);

export type OAuthResult =
  | { ok: true; label: string | undefined }
  | { ok: false; reason: "invalid_token" }
  /** The issuer's keys could not be had: not the caller's fault. */
  | { ok: false; reason: "unavailable" }
  | { ok: false; reason: "insufficient_scope"; scope: string };

export interface OAuthVerifier {
  verify(token: string): Promise<OAuthResult>;
  /** The RFC 9728 document. */
  metadata: { resource: string; authorization_servers: string[]; [key: string]: unknown };
  /** Paths the metadata is served at (the resource's path is appended to the well-known prefix). */
  metadataPaths: readonly string[];
  /** The metadata URL a challenge points to. */
  metadataUrl: string;
  /** The scope a challenge asks for, if any is required. */
  scope: string | undefined;
}

export interface OAuthOptions {
  fetch?: typeof fetch;
  /** Replaces the JWKS (tests). */
  keys?: JWTVerifyGetKey;
}

const WELL_KNOWN = "/.well-known/oauth-protected-resource";

/**
 * A claim value as a contributor label: letters, digits, `.`, `_`, `-`; at most 64 characters. A
 * value that had to be changed gets a short hash of the original, so two subjects never share one.
 */
export function labelFrom(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length <= MAX_LABEL && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return value;
  const clean = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, MAX_LABEL - 9)
    .replace(/[^A-Za-z0-9]+$/, "");
  if (clean === "") return undefined;
  return `${clean}-${createHash("sha256").update(value).digest("hex").slice(0, 8)}`;
}

function scopesOf(payload: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const raw of [payload.scope, payload.scp]) {
    const list = typeof raw === "string" ? raw.split(/\s+/) : Array.isArray(raw) ? raw : [];
    for (const s of list) if (typeof s === "string" && s !== "") out.add(s);
  }
  return out;
}

/** Finds the issuer's JWKS URI from its metadata (RFC 8414, then OpenID Connect discovery). */
async function discoverJwks(issuer: string, fetcher: typeof fetch): Promise<URL> {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/$/, "");
  const candidates = new Set([
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
  ]);
  for (const candidate of candidates) {
    try {
      const res = await fetcher(candidate, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const text = await res.text();
      if (text.length > MAX_DISCOVERY) continue;
      const doc = JSON.parse(text) as { issuer?: unknown; jwks_uri?: unknown };
      // The metadata must name the issuer it was fetched for, or it describes someone else, and
      // its keys must be had as safely as a configured jwksUri would be.
      if (doc.issuer !== issuer || typeof doc.jwks_uri !== "string") continue;
      const jwks = new URL(doc.jwks_uri);
      if (
        jwks.protocol !== "https:" &&
        !(jwks.protocol === "http:" && LOOPBACK.test(jwks.hostname))
      ) {
        continue;
      }
      return jwks;
    } catch {
      // Try the next place.
    }
  }
  throw new Error("The issuer's metadata could not be read.");
}

export function createOAuthVerifier(
  config: OAuthConfig,
  options: OAuthOptions = {},
): OAuthVerifier {
  const fetcher = options.fetch ?? fetch;
  const resource = new URL(config.resource);
  const path = resource.pathname === "/" ? "" : resource.pathname.replace(/\/$/, "");
  const metadataPaths = [...new Set([`${WELL_KNOWN}${path}`, WELL_KNOWN])];
  const scope = config.scopes.length > 0 ? config.scopes.join(" ") : undefined;

  let keys: Promise<JWTVerifyGetKey> | undefined;
  let failedAt = 0;
  const getKeys = (): Promise<JWTVerifyGetKey> => {
    if (options.keys) return Promise.resolve(options.keys);
    if (keys === undefined && Date.now() - failedAt < RETRY_AFTER_MS) {
      return Promise.reject(new Error("The issuer's keys are not available."));
    }
    keys ??= (async () => {
      const uri =
        config.jwksUri !== undefined
          ? new URL(config.jwksUri)
          : await discoverJwks(config.issuer, fetcher);
      return createRemoteJWKSet(uri, {
        timeoutDuration: DISCOVERY_TIMEOUT_MS,
        ...(options.fetch ? { [customFetch]: options.fetch } : {}),
      });
    })().catch((e) => {
      keys = undefined;
      failedAt = Date.now();
      throw e;
    });
    return keys;
  };

  return {
    metadata: {
      resource: config.resource,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ["header"],
      ...(scope !== undefined ? { scopes_supported: config.scopes } : {}),
    },
    metadataPaths,
    metadataUrl: `${resource.origin}${metadataPaths[0]}`,
    scope,
    async verify(token) {
      // A token that is not a JWT of an accepted type is refused before any key is fetched.
      try {
        const typ = decodeProtectedHeader(token).typ;
        if (typ !== undefined && !TOKEN_TYPES.has(typ.toLowerCase())) throw new Error("typ");
      } catch {
        return { ok: false, reason: "invalid_token" };
      }
      let keySet: JWTVerifyGetKey;
      try {
        keySet = await getKeys();
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, keySet, {
          issuer: config.issuer,
          audience: config.resource,
          algorithms: ALGORITHMS,
          clockTolerance: CLOCK_TOLERANCE,
          requiredClaims: ["exp", "sub"],
        }));
      } catch {
        // Expired, wrong audience or issuer, bad signature, unreadable, or keys unreachable: the
        // caller learns nothing more than that the token is not accepted.
        return { ok: false, reason: "invalid_token" };
      }
      if (config.scopes.length > 0) {
        const have = scopesOf(payload);
        if (!config.scopes.every((s) => have.has(s))) {
          return { ok: false, reason: "insufficient_scope", scope: scope as string };
        }
      }
      return { ok: true, label: labelFrom(payload[config.labelClaim]) };
    },
  };
}
