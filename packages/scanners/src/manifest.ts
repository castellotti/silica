// Manifest scanners: `package.json` (name, version, one fact per script, through `json-pointer`)
// and `Makefile` (one fact per target, through `regex`, only where the store enables it).

import { IdPool, slugOf } from "./slug.ts";
import type { ProposedFact, Scanner, ScanResult, Skipped } from "./types.ts";

/** One reference token of a JSON pointer (RFC 6901). */
function token(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

function scanPackageJson(text: string): ScanResult {
  const facts: ProposedFact[] = [];
  const skipped: Skipped[] = [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { facts, skipped: [{ what: "the document", reason: "it is not valid JSON" }] };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { facts, skipped: [{ what: "the document", reason: "it is not a JSON object" }] };
  }
  const o = data as Record<string, unknown>;
  const title = typeof o.name === "string" && o.name !== "" ? o.name : undefined;
  if (title !== undefined) {
    facts.push({
      id: "package-name",
      at: { field: "package_name" },
      extract: { kind: "json-pointer", pointer: "/name" },
    });
  }
  if (typeof o.version === "string" && o.version !== "") {
    facts.push({
      id: "package-version",
      at: { field: "version" },
      extract: { kind: "json-pointer", pointer: "/version" },
    });
  }
  const ids = new IdPool();
  ids.take("package-name");
  ids.take("package-version");
  const scripts = o.scripts;
  if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command !== "string" || command.trim() === "") {
        skipped.push({ what: `script ${name}`, reason: "it is not a command string" });
        continue;
      }
      facts.push({
        id: ids.take(`script-${slugOf(name)}`),
        at: { section: `Script: ${name}` },
        extract: { kind: "json-pointer", pointer: `/scripts/${token(name)}` },
      });
    }
  }
  return { ...(title !== undefined ? { title } : {}), facts, skipped };
}

export const packageJsonScanner: Scanner<Record<string, never>> = {
  name: "package-json",
  scan: (text) => scanPackageJson(text),
};

export interface MakefileOptions {
  /** The store's `sources.allowRegexExtractor`. Without it no fact can be made. */
  allowRegex: boolean;
}

const TARGET = /^([A-Za-z0-9_][A-Za-z0-9_./-]*)[ \t]*:(?![=:])/gm;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

function scanMakefile(text: string, options: MakefileOptions): ScanResult {
  const facts: ProposedFact[] = [];
  const skipped: Skipped[] = [];
  if (!options.allowRegex) {
    return {
      facts,
      skipped: [
        {
          what: "the targets",
          reason: "the store does not enable the regex extractor (sources.allowRegexExtractor)",
        },
      ],
    };
  }
  const ids = new IdPool();
  const seen = new Set<string>();
  for (const m of text.matchAll(TARGET)) {
    const name = m[1] as string;
    if (seen.has(name)) {
      skipped.push({ what: `target ${name}`, reason: "it is defined more than once" });
      continue;
    }
    seen.add(name);
    const extract = {
      kind: "regex" as const,
      pattern: `^${escapeRegex(name)}[ \\t]*:[^\\n]*\\n((?:[ \\t]+[^\\n]*(?:\\n|$))(?:[ \\t]+[^\\n]*(?:\\n|$)|\\n)*)`,
      group: 1,
      flags: "m",
    };
    if (!new RegExp(extract.pattern, extract.flags).test(text)) {
      skipped.push({ what: `target ${name}`, reason: "it has no recipe" });
      continue;
    }
    facts.push({
      id: ids.take(`target-${slugOf(name)}`),
      at: { section: `Make target: ${name}` },
      extract,
    });
  }
  return { facts, skipped };
}

export const makefileScanner: Scanner<MakefileOptions> = {
  name: "makefile",
  scan: scanMakefile,
};
