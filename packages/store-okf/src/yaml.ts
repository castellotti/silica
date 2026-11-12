// YAML parsing for frontmatter and store configuration: plain JSON-like data only.

import { parseDocument } from "yaml";

/** Most alias dereferences allowed in one document (guards against alias bombs). */
const MAX_ALIAS_COUNT = 100;

export type YamlResult = { ok: true; value: unknown } | { ok: false; message: string };

/**
 * Parses one YAML document (YAML 1.2 core schema) into plain data: objects, arrays, strings,
 * finite numbers, booleans and null (`.inf` and `.nan` become those strings). Timestamps stay strings, explicit tags such as `!!binary` or
 * `!!timestamp` are not resolved, merge keys (`<<`) are ordinary keys, and duplicate keys are an
 * error. A mapping key must be a scalar; it becomes its string form.
 */
export function parseYaml(text: string): YamlResult {
  const doc = parseDocument(text, {
    prettyErrors: false,
    resolveKnownTags: false,
    uniqueKeys: true,
  });
  const first = doc.errors[0];
  if (first) return { ok: false, message: first.message.split("\n")[0] ?? first.code };
  let js: unknown;
  try {
    js = doc.toJS({ mapAsMap: true, maxAliasCount: MAX_ALIAS_COUNT });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  return toPlain(js);
}

function toPlain(v: unknown): YamlResult {
  if (v instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, item] of v) {
      if (k !== null && typeof k === "object") {
        return { ok: false, message: "a mapping key must be a scalar, not a collection" };
      }
      const key = String(k);
      if (Object.hasOwn(out, key)) {
        return { ok: false, message: `duplicate key ${JSON.stringify(key)}` };
      }
      const plain = toPlain(item);
      if (!plain.ok) return plain;
      // defineProperty: a `__proto__` key must stay an ordinary key, not set the prototype.
      Object.defineProperty(out, key, {
        value: plain.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const item of v) {
      const plain = toPlain(item);
      if (!plain.ok) return plain;
      out.push(plain.value);
    }
    return { ok: true, value: out };
  }
  if (v === null || typeof v === "string" || typeof v === "boolean") return { ok: true, value: v };
  if (typeof v === "number") {
    // JSON has no infinities or NaN: keep their YAML spelling, so every value has a canonical form.
    if (Number.isFinite(v)) return { ok: true, value: v };
    return { ok: true, value: Number.isNaN(v) ? ".nan" : v > 0 ? ".inf" : "-.inf" };
  }
  return { ok: false, message: `unsupported YAML value (${typeof v})` };
}
