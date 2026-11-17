import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";

/** The shared fixture vault. */
export const FIXTURE_VAULT = fileURLToPath(
  new URL("../../../fixtures/vault-obsidian", import.meta.url),
);

const temps: string[] = [];

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A fresh temporary directory, removed after the test. */
export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "silica-vault-"));
  temps.push(dir);
  return dir;
}

/** A copy of the fixture vault. */
export async function fixtureCopy(): Promise<string> {
  const dir = join(await tempDir(), "vault");
  await cp(FIXTURE_VAULT, dir, { recursive: true });
  return dir;
}

/** A vault holding exactly these files (path to text). */
export async function vaultWith(files: Record<string, string>): Promise<string> {
  const dir = join(await tempDir(), "vault");
  await write(dir, files);
  return dir;
}

export async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
}

export function read(dir: string, path: string): Promise<string> {
  return readFile(join(dir, path), "utf8");
}

/** The sidecar as a JSON text for a vault: `notes` keyed by note id. */
export function sidecarOf(notes: Record<string, unknown>): string {
  return `${JSON.stringify({ v: 1, notes }, null, 2)}\n`;
}

/** Runs git in `cwd` with a fixed identity and no inherited `GIT_*` variables. */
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
