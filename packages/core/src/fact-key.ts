import type { FactKey } from "./model.ts";

/** Fact ids: lowercase letters, digits and hyphens. Assigned at creation, never positional. */
export const FACT_ID_PATTERN = /^[a-z0-9-]+$/;

/** Human-readable form of {@link FACT_ID_PATTERN}, for error messages. */
export const FACT_ID_HINT = "[a-z0-9-]+";

/**
 * Checks a concept id: a bundle-relative path without `.md`, using `/` separators.
 * Returns a reason when invalid, undefined when valid.
 */
export function conceptIdProblem(id: string): string | undefined {
  if (id.length === 0) return "is empty";
  if (id.includes("#")) return "contains '#'";
  if (id.includes("\\")) return "contains a backslash";
  if (/[\p{Cc}\u2028\u2029]/u.test(id)) return "contains a control character";
  if (id.startsWith("/") || id.endsWith("/")) return "starts or ends with '/'";
  if (id.toLowerCase().endsWith(".md")) return "ends with '.md'";
  for (const segment of id.split("/")) {
    if (segment === "") return "has an empty path segment";
    if (segment === "." || segment === "..") return "has a '.' or '..' path segment";
  }
  return undefined;
}

export function isFactId(id: string): boolean {
  return FACT_ID_PATTERN.test(id);
}

/** Why `concept#fact` is not a valid fact key, or undefined when it is. */
function factKeyProblem(concept: string, fact: string): string | undefined {
  const problem = conceptIdProblem(concept);
  if (problem !== undefined) return `concept id ${problem}`;
  if (!isFactId(fact)) return `fact id must match ${FACT_ID_HINT}`;
  return undefined;
}

export function formatFactKey(concept: string, fact: string): FactKey {
  const problem = factKeyProblem(concept, fact);
  if (problem !== undefined) {
    throw new Error(`Invalid fact key ${JSON.stringify(`${concept}#${fact}`)}: ${problem}`);
  }
  return `${concept}#${fact}`;
}

export type ParsedFactKey =
  | { ok: true; concept: string; fact: string; key: FactKey }
  | { ok: false; error: string };

export function parseFactKey(key: string): ParsedFactKey {
  const hash = key.indexOf("#");
  if (hash === -1) return { ok: false, error: "missing '#' between concept id and fact id" };
  const concept = key.slice(0, hash);
  const fact = key.slice(hash + 1);
  const problem = factKeyProblem(concept, fact);
  if (problem !== undefined) return { ok: false, error: problem };
  return { ok: true, concept, fact, key: key as FactKey };
}

export function isFactKey(value: unknown): value is FactKey {
  return typeof value === "string" && parseFactKey(value).ok;
}
