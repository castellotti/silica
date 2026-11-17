// Tests the packed artifacts the way a user gets them: every published package is packed to a
// tarball, the tarballs are installed into an empty project with an empty npm cache, and the quick
// start is run against that install. Nothing here publishes anything.
//
// Usage: node scripts/pack-test.ts [--keep] [--tarballs <dir>]   (run `npm run build` and the CLI bundle first, or
//        use `npm run pack:test`, which does)

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
// With --tarballs <dir> the tested tarballs are kept there: those exact files are what is published.
const tarballsFlag = process.argv.indexOf("--tarballs");
const keepTarballs = tarballsFlag === -1 ? undefined : process.argv[tarballsFlag + 1];

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

async function published(): Promise<Array<{ dir: string; manifest: Manifest }>> {
  const out: Array<{ dir: string; manifest: Manifest }> = [];
  for (const name of await readdir(join(ROOT, "packages"))) {
    const dir = join(ROOT, "packages", name);
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as Manifest;
    if (!manifest.private) out.push({ dir, manifest });
  }
  return out;
}

function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${what}\n`);
  if (!ok) throw new Error(`pack test failed: ${what}`);
}

const work = await mkdtemp(join(tmpdir(), "silica-pack-"));
try {
  const packs = keepTarballs ? resolve(keepTarballs) : join(work, "tarballs");
  const project = join(work, "project");
  const cache = join(work, "npm-cache");
  await mkdir(packs, { recursive: true });
  await mkdir(project);

  const packages = await published();
  check(packages.length > 0, `${packages.length} packages to publish`);
  const versions = new Set(packages.map((p) => p.manifest.version));
  check(versions.size === 1, `one version across packages (${[...versions].join(", ")})`);

  const tarballs: string[] = [];
  for (const { dir, manifest } of packages) {
    const name = run("npm", ["pack", "--pack-destination", packs, "--silent"], dir).trim();
    tarballs.push(join(packs, name.split("\n").pop() as string));
    check(true, `packed ${manifest.name}`);
  }

  await writeFile(
    join(project, "package.json"),
    '{ "name": "silica-pack-test", "private": true, "type": "module" }\n',
  );
  // An empty cache and no lockfile: what a first-time user's machine has.
  run("npm", ["install", "--cache", cache, "--no-audit", "--no-fund", ...tarballs], project);

  const bin = join(project, "node_modules", ".bin", "silica");
  const silica = (args: string[], cwd = project) =>
    run(bin, args, cwd, { SILICA_HOME: join(work, "home") });

  const version = silica(["--version"]).trim();
  check(version.includes([...versions][0] as string), `silica --version says ${version}`);

  silica(["init", "store"]);
  const store = join(project, "store");
  // The command exits with 1 on an error, which `run` raises.
  silica(["check-store"], store);
  check(true, "check-store passes on a new store");
  const found = silica(["lookup", "service", "--json"], store);
  check(JSON.parse(found) !== null, "lookup answers");

  // A library consumer: the packed core and runtime import and expose their entry points.
  await writeFile(
    join(project, "consumer.mjs"),
    [
      'import { verifyFact, LEVELS } from "@castellotti/core";',
      'import { Engine } from "@castellotti/runtime";',
      'import { startSilicaHttp } from "@castellotti/mcp-server";',
      'import { loadBundle } from "@castellotti/store-okf";',
      'if (typeof verifyFact !== "function" || !LEVELS.includes("re-derived")) throw new Error("core");',
      'if (typeof Engine.start !== "function") throw new Error("runtime");',
      'if (typeof startSilicaHttp !== "function") throw new Error("mcp-server");',
      'if (typeof loadBundle !== "function") throw new Error("store-okf");',
      'console.log("imports ok");',
    ].join("\n"),
  );
  check(run("node", ["consumer.mjs"], project).includes("imports ok"), "the packages import");
  process.stdout.write("\nPacked artifacts pass.\n");
} finally {
  if (keep) process.stdout.write(`kept ${work}\n`);
  else await rm(work, { recursive: true, force: true });
}
