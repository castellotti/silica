// Builds the Claude Code plugin into one self-contained directory: the plugin files, the bundled
// CLI (which also serves the MCP tools), and a `bin/silica` launcher.
// Usage: node scripts/build.ts [outdir]   (default: dist/silica)

import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "../../cli/scripts/bundle.ts";

const PACKAGE_DIR = join(import.meta.dirname, "..");

/** `bin/silica`: Claude Code puts `bin/` on the PATH of its Bash tool while the plugin is enabled. */
const LAUNCHER = `#!/bin/sh
# Runs the Silica CLI bundled with this plugin.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$here/../lib/silica.mjs" "$@"
`;

/** Writes the plugin to `outdir` (replacing what is there) and returns its path. */
export async function buildPlugin(outdir = join(PACKAGE_DIR, "dist", "silica")): Promise<string> {
  const pkg = JSON.parse(
    await readFile(join(PACKAGE_DIR, "..", "cli", "package.json"), "utf8"),
  ) as {
    version: string;
  };
  await rm(outdir, { recursive: true, force: true });
  await mkdir(join(outdir, "bin"), { recursive: true });
  await cp(join(PACKAGE_DIR, "plugin"), outdir, { recursive: true });

  const manifestPath = join(outdir, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.version = pkg.version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  await bundle(join(outdir, "lib", "silica.mjs"));
  await writeFile(join(outdir, "bin", "silica"), LAUNCHER);
  await chmod(join(outdir, "bin", "silica"), 0o755);
  return outdir;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(
    await buildPlugin(process.argv[2] === undefined ? undefined : resolve(process.argv[2])),
  );
}
