// Test helpers: stores and directories as real git repositories (a work tree and a bare remote), so
// the engine can clone them like any remote.

import { execFileSync } from "node:child_process";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");

/** Runs git in `cwd` with a fixed identity, no signing and no inherited `GIT_*` variables. */
export function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return execFileSync(
    "git",
    [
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
    { cwd, env, encoding: "utf8" },
  ).trim();
}

export interface Repo {
  /** The bare remote: pass this as a store's or directory's `remote`. */
  remote: string;
  /** A work tree to edit, commit and push from. */
  work: string;
}

export async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

/** Commits a work tree and clones it bare to `<root>/<name>.git`. */
function publish(root: string, name: string, work: string): Repo {
  git(work, "init", "-q", "-b", "main");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  const remote = join(root, `${name}.git`);
  git(root, "clone", "-q", "--bare", work, remote);
  return { remote, work };
}

/** A repository with these files. */
export async function repoWith(
  root: string,
  name: string,
  files: Record<string, string>,
): Promise<Repo> {
  const work = join(root, `${name}-work`);
  await mkdir(work, { recursive: true });
  await writeFiles(work, files);
  return publish(root, name, work);
}

/** A repository holding a copy of the shared fixture store. */
export async function fixtureRepo(root: string, name: string): Promise<Repo> {
  const work = join(root, `${name}-work`);
  await cp(FIXTURE, work, { recursive: true });
  return publish(root, name, work);
}

/** Files of a small store with one note: `text` is its whole body. */
export function noteStore(title: string, text: string): Record<string, string> {
  return {
    ".silica/config.yaml": "format: okf\nrole: store\n",
    "notes/note.md": `---\ntype: Note\ntitle: ${title}\n---\n\n${text}\n`,
  };
}

export interface ListingSpec {
  id: string;
  remote: string;
  branch?: string;
  title?: string;
  description?: string;
  tags?: string[];
  audience?: "public" | "restricted";
  access?: string;
}

/** Files of a directory store listing these stores. */
export function directoryStore(listings: readonly ListingSpec[]): Record<string, string> {
  const files: Record<string, string> = {
    ".silica/config.yaml": "format: okf\nrole: directory\n",
  };
  for (const l of listings) {
    const lines = [
      "---",
      "type: Knowledge Store",
      `title: ${l.title ?? l.id}`,
      ...(l.description ? [`description: ${l.description}`] : []),
      ...(l.tags ? [`tags: [${l.tags.join(", ")}]`] : []),
      "x-silica:",
      "  v: 1",
      "  store:",
      `    id: ${l.id}`,
      `    remote: ${JSON.stringify(l.remote)}`,
      ...(l.branch ? [`    branch: ${l.branch}`] : []),
      `    audience: ${l.audience ?? "public"}`,
      `    access: ${JSON.stringify(l.access ?? "none")}`,
      "---",
      "",
      `# ${l.title ?? l.id}`,
      "",
    ];
    files[`stores/${l.id}.md`] = lines.join("\n");
  }
  return files;
}
