// Silica as an OAuth 2.1 resource server (MCP authorization spec, revision 2026-07-28). It checks
// bearer JWTs from one configured issuer and publishes RFC 9728 protected-resource metadata so a
// client can find that issuer. It issues no token and holds no secret: the keys come from the
// issuer's JWKS. A token's audience must be this server (RFC 8707); nothing else is accepted.

import type { OAuthConfig } from "@silica/core";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

export type { OAuthConfig } from "@silica/core";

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

export type OAuthResult =
  | { ok: true; label: string | undefined }
  | { ok: false; reason: "invalid_token" }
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

/** A claim value as a contributor label: letters, digits, `.`, `_`, `-`; at most 64 characters. */
export function labelFrom(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, MAX_LABEL)
    .replace(/[^A-Za-z0-9]+$/, "");
  return label === "" ? undefined : label;
}

function scopesOf(payload: Record<string, unknown>): Set<string> {
  const raw = payload.scope ?? payload.scp;
  const list = typeof raw === "string" ? raw.split(/\s+/) : Array.isArray(raw) ? raw : [];
  return new Set(list.filter((s): s is string => typeof s === "string" && s !== ""));
}

/** Finds the issuer's JWKS URI from its metadata (RFC 8414, then OpenID Connect discovery). */
async function discoverJwks(issuer: string, fetcher: typeof fetch): Promise<URL> {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/$/, "");
  const candidates = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
  ];
  for (const candidate of candidates) {
    try {
      const res = await fetcher(candidate, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const doc = (await res.json()) as { issuer?: unknown; jwks_uri?: unknown };
      // The metadata must name the issuer it was fetched for, or it describes someone else.
      if (doc.issuer !== issuer || typeof doc.jwks_uri !== "string") continue;
      return new URL(doc.jwks_uri);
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
  const getKeys = (): Promise<JWTVerifyGetKey> => {
    if (options.keys) return Promise.resolve(options.keys);
    keys ??= (async () => {
      const uri =
        config.jwksUri !== undefined
          ? new URL(config.jwksUri)
          : await discoverJwks(config.issuer, fetcher);
      return createRemoteJWKSet(uri, { timeoutDuration: DISCOVERY_TIMEOUT_MS });
    })().catch((e) => {
      keys = undefined; // The issuer may be reachable next time.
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
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, await getKeys(), {
          issuer: config.issuer,
          audience: config.resource,
          algorithms: ALGORITHMS,
          clockTolerance: CLOCK_TOLERANCE,
          requiredClaims: ["exp"],
        }));
      } catch {
        // Expired, wrong audience or issuer, bad signature, unreadable, or keys unreachable: the
        // caller learns nothing more than that the token is not accepted.
        return { ok: false, reason: "invalid_token" };
      }
      if (config.scopes.length > 0) {
        const have = scopesOf(payload);
        if (!config.scopes.every((s) => have.has(s))) {
          return { ok: false, reason: "insufficient_scope", scope: config.scopes.join(" ") };
        }
      }
      return { ok: true, label: labelFrom(payload[config.labelClaim]) };
    },
  };
}
