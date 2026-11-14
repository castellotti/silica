// Bundles the CLI and its dependencies into one ES module file that runs with plain `node`.
// Usage: node scripts/bundle.ts [outfile]   (default: dist/silica.mjs)

import { chmod, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const PACKAGE_DIR = join(import.meta.dirname, "..");

/** Writes the bundle to `outfile` and returns its path. */
export async function bundle(outfile = join(PACKAGE_DIR, "dist", "silica.mjs")): Promise<string> {
  const pkg = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8")) as {
    version: string;
  };
  await build({
    entryPoints: [join(PACKAGE_DIR, "src", "bin.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.19",
    // Workspace packages are bundled from their TypeScript sources; no build step is needed.
    conditions: ["@silica/source"],
    define: { SILICA_VERSION: JSON.stringify(pkg.version) },
    // Bundled CommonJS dependencies may call `require` for Node built-ins.
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __silicaRequire } from "node:module";',
        "const require = __silicaRequire(import.meta.url);",
      ].join("\n"),
    },
    legalComments: "eof",
    logLevel: "warning",
  });
  await chmod(outfile, 0o755);
  return outfile;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await bundle(process.argv[2] === undefined ? undefined : resolve(process.argv[2])));
}
