// `silica init`: a minimal OKF store, ready for concepts. Nothing existing is overwritten.

import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { STORE_CONFIG } from "@silica/runtime";

/** The directory cannot become a store: it is one already, or the title is empty. */
export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitError";
  }
}

export interface InitResult {
  /** Files written, relative to the store directory, `/`-separated. */
  created: string[];
  /** Files that existed and were left as they were. */
  kept: string[];
}

/** Creates `.silica/config.yaml` and, if missing, `index.md` in `dir` (created if needed). */
export async function initStore(dir: string, title = basename(dir)): Promise<InitResult> {
  if (oneLine(title) === "") {
    throw new InitError("The store title must not be empty; pass --title <text>.");
  }
  await mkdir(join(dir, ".silica"), { recursive: true });
  const result: InitResult = { created: [], kept: [] };
  if (!(await create(join(dir, STORE_CONFIG), storeConfig(title)))) {
    throw new InitError(`${dir} is already a Silica store: ${STORE_CONFIG} exists.`);
  }
  result.created.push(STORE_CONFIG);
  if (await create(join(dir, "index.md"), rootIndex(title))) result.created.push("index.md");
  else result.kept.push("index.md");
  return result;
}

/** Writes a new file; false if it already exists. */
async function create(path: string, text: string): Promise<boolean> {
  try {
    await writeFile(path, text, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function storeConfig(title: string): string {
  // JSON strings are valid YAML double-quoted scalars, so any title is written safely.
  return `# Silica store settings.
format: okf
role: store
title: ${JSON.stringify(oneLine(title))}
sources:
  # The sources Silica may read to check facts. Nothing is read until it is listed here, e.g.:
  #   - { kind: file, path: snapshots }
  #   - { kind: git, host: git.example.com, repo: "team-x/*" }
  #   - { kind: http, host: docs.example.com }
  allow: []
write: { mode: disabled }
research: { inline: false }
`;
}

function rootIndex(title: string): string {
  return `---
okf_version: "0.2"
---

# ${oneLine(title)}
`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
