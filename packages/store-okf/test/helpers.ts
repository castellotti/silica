import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type StoreConfig, validateStoreConfig } from "@castellotti/core";
import { afterEach } from "vitest";
import { IssueList, type StoreIssue } from "../src/issues.ts";

/** The shared fixture store. */
export const FIXTURE_STORE = fileURLToPath(new URL("../../../fixtures/store-okf", import.meta.url));

/** Joins lines into a document. */
export function md(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

/** A concept file: YAML frontmatter lines, then body lines. */
export function concept(frontmatter: string[], ...body: string[]): string {
  return md("---", ...frontmatter, "---", "", ...body);
}

export function defaultConfig(overrides: Record<string, unknown> = {}): StoreConfig {
  const result = validateStoreConfig(overrides);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
}

export function newIssues(): IssueList {
  return new IssueList();
}

/** Issues reduced to `severity rule path` strings, for compact assertions. */
export function brief(issues: readonly StoreIssue[]): string[] {
  return issues.map((i) => `${i.severity} ${i.rule} ${i.file}${i.path ? ` ${i.path}` : ""}`);
}

const temps: string[] = [];

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A temporary directory with these files (bundle-relative path → content), removed after the test. */
export async function tempBundle(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "silica-okf-"));
  temps.push(root);
  await writeFiles(root, files);
  return root;
}

export async function writeFiles(
  root: string,
  files: Record<string, string | Uint8Array>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** Runs git in `dir` with a fixed identity and no signing; returns its trimmed output. */
export function git(dir: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { env, encoding: "utf8" },
  ).trim();
}
