// Bundles the extension into one ES module that Pi loads. The packages Pi provides to extensions
// stay out of the bundle (a second copy would not share Pi's registries); Silica's own packages,
// and what they use, are bundled so that installing the package needs nothing else.
// Usage: node scripts/build.ts [outfile]   (default: dist/extension.mjs)

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const PACKAGE_DIR = join(import.meta.dirname, "..");

/** The packages the host supplies; see Pi's packages documentation. */
export const HOST_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

/** Writes the bundle to `outfile` and returns its path. */
export async function bundle(
  outfile = join(PACKAGE_DIR, "dist", "extension.mjs"),
): Promise<string> {
  await build({
    entryPoints: [join(PACKAGE_DIR, "src", "index.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.19",
    conditions: ["@silica/source"],
    external: HOST_PACKAGES.flatMap((name) => [name, `${name}/*`]),
    // Bundled CommonJS dependencies may call `require` for Node built-ins.
    banner: {
      js: [
        'import { createRequire as __silicaRequire } from "node:module";',
        "const require = __silicaRequire(import.meta.url);",
      ].join("\n"),
    },
    legalComments: "eof",
    logLevel: "warning",
  });
  return outfile;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await bundle(process.argv[2] === undefined ? undefined : resolve(process.argv[2])));
}
