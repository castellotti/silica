// The generator's configuration (`generate.yaml`): which sources to read, which concept each one
// becomes, and which scanners to apply. Types and validation only; scanning and writing are
// elsewhere.

import { conceptIdProblem } from "./fact-key.ts";
import type { Extract, FactSpec, Locus, SourceRecipe } from "./model.ts";
import {
  bool,
  type Ctx,
  enumOf,
  knownKeys,
  list,
  obj,
  opt,
  req,
  run,
  str,
  type Validation,
} from "./validate/kit.ts";
import { validateFactSpec, validateSourceRecipe } from "./validate/model.ts";

export const GENERATE_VERSION = 1;

/** The scanners that can be named in `scanners`. Declared `facts` need no scanner. */
export const SCANNER_NAMES = ["markdown", "package-json", "makefile"] as const;
export type ScannerName = (typeof SCANNER_NAMES)[number];

/** Where a source's files are: one file, or the files of a directory that match a glob. */
export type GenerateFrom =
  | { kind: "file"; path: string }
  | { kind: "file"; dir: string; glob: string }
  | { kind: "git"; repo: string; ref?: string; path: string }
  | { kind: "git"; repo: string; ref?: string; dir: string; glob: string }
  | { kind: "http"; url: string };

/** A fact named in the configuration: the scanner reads nothing, the fetched text is extracted. */
export interface DeclaredFact {
  id: string;
  at: Locus;
  extract: Extract;
}

export interface GenerateSource {
  from: GenerateFrom;
  /**
   * Concept id, with `{stem}` (file name without its extension) and `{path}` (path under the
   * directory, without its extension) for sources with a glob.
   */
  concept: string;
  /** OKF `type` of a new concept. */
  type: string;
  /** Title of a new concept; default: the document's first heading, else the file name. */
  title?: string;
  description?: string;
  /** Key of the recipe in `x-silica.sources`. */
  sourceId: string;
  /** Absent: by the file's name (see {@link scannerForFile}). */
  scanners?: ScannerName[];
  /** Words in a heading that make the code blocks under it facts. */
  codeblocks?: string[];
  facts: DeclaredFact[];
}

export interface GenerateConfig {
  v: 1;
  /** Whether the generator writes a pin for each fact (default true). */
  pin: boolean;
  sources: GenerateSource[];
}

const SOURCE_KEYS = [
  "from",
  "concept",
  "type",
  "title",
  "description",
  "sourceId",
  "scanners",
  "codeblocks",
  "facts",
] as const;

/** Default words: headings about getting the thing running. */
export const DEFAULT_CODEBLOCK_WORDS = ["install", "run", "test", "build"] as const;

const SOURCE_ID = /^[a-z0-9][a-z0-9-]*$/;

function checkFrom(ctx: Ctx, v: unknown, path: string): GenerateFrom | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  const kind = req(ctx, o, "kind", path, enumOf(["file", "git", "http"] as const));
  if (kind === undefined) return undefined;
  if (kind === "http") {
    knownKeys(ctx, o, path, ["kind", "url"], "error");
    const url = req(ctx, o, "url", path, str);
    if (url === undefined) return undefined;
    return checkRecipe(ctx, { kind, url }, path) ? { kind, url } : undefined;
  }
  const keys =
    kind === "git"
      ? ["kind", "repo", "ref", "path", "dir", "glob"]
      : ["kind", "path", "dir", "glob"];
  knownKeys(ctx, o, path, keys, "error");
  const p = opt(ctx, o, "path", path, str);
  const dir = opt(ctx, o, "dir", path, str);
  const glob = opt(ctx, o, "glob", path, str);
  const repo = kind === "git" ? req(ctx, o, "repo", path, str) : undefined;
  const ref = kind === "git" ? opt(ctx, o, "ref", path, str) : { ok: true, value: undefined };
  if (!p.ok || !dir.ok || !glob.ok || !ref.ok || (kind === "git" && repo === undefined)) {
    return undefined;
  }
  const many = dir.value !== undefined || glob.value !== undefined;
  if (many && p.value !== undefined) {
    return ctx.error(path, "name either 'path' (one file) or 'dir' with 'glob', not both");
  }
  if (many && (dir.value === undefined || glob.value === undefined)) {
    return ctx.error(path, "'dir' and 'glob' go together");
  }
  if (!many && p.value === undefined) {
    return ctx.error(path, "name 'path' (one file) or 'dir' with 'glob' (several)");
  }
  const location = ((p.value ?? dir.value) as string).replace(/(?<=.)\/+$/, "");
  const recipe: Record<string, unknown> = { kind, path: location };
  if (kind === "git") {
    recipe.repo = repo;
    if (ref.value !== undefined) recipe.ref = ref.value;
  }
  if (!checkRecipe(ctx, recipe, path)) return undefined;
  const head =
    kind === "git"
      ? { kind, repo: repo as string, ...(ref.value !== undefined ? { ref: ref.value } : {}) }
      : { kind };
  if (!many) return { ...head, path: location } as GenerateFrom;
  return { ...head, dir: location, glob: glob.value as string } as GenerateFrom;
}

/** The location must pass the same checks as a source recipe in a concept. */
function checkRecipe(ctx: Ctx, recipe: unknown, path: string): boolean {
  const checked = validateSourceRecipe(recipe, path);
  if (checked.ok) return true;
  for (const issue of checked.errors) ctx.error(issue.path, issue.message);
  return false;
}

function checkDeclared(ctx: Ctx, v: unknown, path: string): DeclaredFact | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["id", "at", "extract"], "error");
  const spec = validateFactSpec({ ...o, mode: "derived", source: "source" }, path);
  if (!spec.ok) {
    for (const issue of spec.errors) ctx.error(issue.path, issue.message);
    return undefined;
  }
  const fact: FactSpec = spec.value;
  if (fact.extract === undefined) return ctx.error(path, "a declared fact needs an 'extract'");
  return { id: fact.id, at: fact.at, extract: fact.extract };
}

/** The scanner a file gets when its source names none: by the file's name, else markdown. */
export function scannerForFile(path: string): ScannerName {
  const name = path.split("/").at(-1);
  if (name === "package.json") return "package-json";
  if (name === "Makefile" || name === "makefile" || name === "GNUmakefile") return "makefile";
  return "markdown";
}

function checkSource(ctx: Ctx, v: unknown, path: string): GenerateSource | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, SOURCE_KEYS, "error");
  const from = req(ctx, o, "from", path, checkFrom);
  const concept = req(ctx, o, "concept", path, str);
  const type = opt(ctx, o, "type", path, str, "Document");
  const title = opt(ctx, o, "title", path, str);
  const description = opt(ctx, o, "description", path, str);
  const sourceId = opt(ctx, o, "sourceId", path, str, "source");
  const facts = opt(ctx, o, "facts", path, (c, x, p) => list(c, x, p, checkDeclared), []);
  const scanners = opt(ctx, o, "scanners", path, (c, x, p) => list(c, x, p, enumOf(SCANNER_NAMES)));
  const codeblocks = opt(ctx, o, "codeblocks", path, (c, x, p) => list(c, x, p, str));
  if (
    from === undefined ||
    concept === undefined ||
    !type.ok ||
    !title.ok ||
    !description.ok ||
    !sourceId.ok ||
    !facts.ok ||
    !scanners.ok ||
    !codeblocks.ok
  ) {
    return undefined;
  }
  if (!SOURCE_ID.test(sourceId.value)) {
    return ctx.error(`${path}.sourceId`, "must be lowercase letters, digits and '-'");
  }
  const many = "glob" in from;
  const sample = concept.replace(/\{(?:stem|path)\}/g, "a");
  const problem = conceptIdProblem(sample);
  if (problem !== undefined) return ctx.error(`${path}.concept`, `the concept id ${problem}`);
  if (many && !/\{(?:stem|path)\}/.test(concept)) {
    return ctx.error(`${path}.concept`, "a source with a glob needs {stem} or {path} in 'concept'");
  }
  const names = scanners.value ?? (facts.value.length > 0 ? [] : undefined);
  if (names?.length === 0 && facts.value.length === 0) {
    return ctx.error(path, "has no scanner and no facts, so it makes nothing");
  }
  if (many && facts.value.length > 0) {
    return ctx.error(`${path}.facts`, "declared facts are for one file, not a glob");
  }
  if (codeblocks.value !== undefined && (names ?? ["markdown"]).includes("markdown") === false) {
    return ctx.error(`${path}.codeblocks`, "applies to the markdown scanner only");
  }
  return {
    from,
    concept,
    type: type.value,
    ...(title.value !== undefined ? { title: title.value } : {}),
    ...(description.value !== undefined ? { description: description.value } : {}),
    sourceId: sourceId.value,
    ...(names !== undefined ? { scanners: names } : {}),
    ...(codeblocks.value !== undefined ? { codeblocks: codeblocks.value } : {}),
    facts: facts.value,
  };
}

function checkConfig(ctx: Ctx, v: unknown, path: string): GenerateConfig | undefined {
  const o = obj(ctx, v, path);
  if (!o) return undefined;
  knownKeys(ctx, o, path, ["v", "pin", "sources"], "error");
  if (o.v !== GENERATE_VERSION) return ctx.error("v", `must be ${GENERATE_VERSION}`);
  const pin = opt(ctx, o, "pin", path, bool, true);
  const sources = req(ctx, o, "sources", path, (c, x, p) => list(c, x, p, checkSource));
  if (!pin.ok || sources === undefined) return undefined;
  if (sources.length === 0) return ctx.error("sources", "lists no sources");
  return { v: GENERATE_VERSION, pin: pin.value, sources };
}

export function validateGenerateConfig(value: unknown): Validation<GenerateConfig> {
  return run(value, "", checkConfig);
}

/** The concept id a file becomes: `{stem}` and `{path}` filled in. `rel` is the file's path. */
export function conceptIdFor(template: string, rel: string): string {
  const path = rel.replace(/\.[^./]*$/, "");
  const stem = path.slice(path.lastIndexOf("/") + 1);
  return template.replaceAll("{stem}", stem).replaceAll("{path}", path);
}

/** The recipe of one file of a source. `rel` is the file's path under `dir` for a glob. */
export function recipeFor(from: GenerateFrom, rel?: string): SourceRecipe {
  if (from.kind === "http") return { kind: "http", url: from.url };
  const path =
    "glob" in from
      ? from.dir === "."
        ? (rel as string)
        : `${from.dir}/${rel as string}`
      : from.path;
  if (from.kind === "file") return { kind: "file", path };
  return {
    kind: "git",
    repo: from.repo,
    ...(from.ref !== undefined ? { ref: from.ref } : {}),
    path,
  };
}
