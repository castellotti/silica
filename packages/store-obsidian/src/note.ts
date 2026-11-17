// One vault note read as Silica facts. Notes are plain Obsidian notes: frontmatter is optional and
// flat, and nothing in them is Silica's. The facts a note holds are declared in the sidecar.

import {
  conceptIdProblem,
  type FactSpec,
  isPlainObject,
  type MdBlocks,
  readXSilica,
  type SourceRef,
  type StoreConfig,
  scanMarkdown,
  type XSilica,
} from "@castellotti/core";
import {
  BODY_FACT_ID,
  buildFact,
  type Concept,
  checkFact,
  type IssueList,
  nonEmptyString,
  parseYaml,
  reportDuplicateHeadings,
  stringList,
} from "@castellotti/store-okf";
import { refsOf, type SidecarNote, xSilicaOf } from "./sidecar.ts";
import { flattenWikilinks } from "./wikilinks.ts";

/** Notes of these types are navigation (claude-obsidian's index, log, hot cache): never served. */
const META_TYPES: ReadonlySet<string> = new Set(["meta"]);

/** The flat frontmatter of a note: undefined when it has none or cannot be read. */
export function readNoteFrontmatter(
  blocks: MdBlocks,
  file: string,
  issues: IssueList,
): Record<string, unknown> | undefined {
  if (blocks.start === 0) return undefined;
  const parsed = parseYaml(blocks.lines.slice(1, blocks.start - 1).join("\n"));
  if (!parsed.ok) {
    issues.warn(
      "vault-note",
      file,
      `frontmatter is not valid YAML, so it is ignored: ${parsed.message}`,
    );
    return undefined;
  }
  if (parsed.value === null) return {};
  if (!isPlainObject(parsed.value)) {
    issues.warn("vault-note", file, "frontmatter is not a mapping, so it is ignored");
    return undefined;
  }
  return parsed.value;
}

/** The title of a note: `title`, else its first top-level heading, else the file name. */
function titleOf(id: string, fm: Record<string, unknown> | undefined, blocks: MdBlocks): string {
  const named = nonEmptyString(fm?.title);
  if (named !== undefined) return named;
  const h1 = blocks.headings.find((h) => h.level === 1);
  const heading = h1 === undefined ? undefined : nonEmptyString(h1.text);
  return heading ?? (id.split("/").at(-1) as string);
}

/**
 * Parses a note. Tolerant: whatever is wrong is reported in `issues`, and the note is still
 * served. A note with no facts in the sidecar is served as one fact holding its whole body, with
 * no source. Returns undefined for a note that is not a concept (a navigation note, an id Silica
 * cannot key).
 */
export function parseNote(
  id: string,
  file: string,
  text: string,
  entry: SidecarNote | undefined,
  config: StoreConfig,
  issues: IssueList,
): Concept | undefined {
  const problem = conceptIdProblem(id);
  if (problem !== undefined) {
    issues.error("concept-id", file, `cannot be a concept: its id ${problem}`);
    return undefined;
  }
  const blocks = scanMarkdown(text);
  const fm = readNoteFrontmatter(blocks, file, issues);
  const type = nonEmptyString(fm?.type);
  if (type !== undefined && META_TYPES.has(type.toLowerCase())) return undefined;

  const concept: Concept = {
    id,
    file,
    title: titleOf(id, fm, blocks),
    tags: stringList(fm?.tags),
    aliases: stringList(fm?.aliases),
    facts: [],
  };
  if (type !== undefined) concept.type = type;
  const description = nonEmptyString(fm?.description);
  if (description !== undefined) concept.description = description;
  reportDuplicateHeadings(blocks, file, issues);

  const refs: Map<string, SourceRef> = entry === undefined ? new Map() : refsOf(entry, id, issues);
  const where = `notes.${id}`;
  let specs: FactSpec[] = [];
  let xs: XSilica | undefined;
  if (entry !== undefined) {
    const reading = readXSilica(xSilicaOf(entry), where);
    for (const w of reading.warnings) issues.warn("x-silica", file, w.message, w.path);
    for (const e of reading.errors) issues.error("x-silica", file, e.message, e.path);
    if (reading.ok) {
      xs = reading.value;
      specs = reading.value.facts;
    }
  }
  const declared = specs.length > 0;
  if (!declared) specs = [{ id: BODY_FACT_ID, at: { body: true } }];
  specs.forEach((spec, i) => {
    const fact = buildFact(concept, spec, blocks, fm, xs, refs);
    // Served as a reader sees it: a wikilink is its alias or its note name. Code stays as written.
    if (fact.value !== undefined && !("codeblock" in spec.at)) {
      fact.value = flattenWikilinks(fact.value);
    }
    if (declared) checkFact(fact, `${where}.facts[${i}]`, file, config, issues);
    concept.facts.push(fact);
  });
  return concept;
}
