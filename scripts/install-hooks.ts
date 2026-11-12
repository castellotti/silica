// Opt-in: installs a git pre-push hook that runs `npm run check`.
// Usage: npm run hooks:install            install (refuses to replace a foreign hook)
//        npm run hooks:install -- --remove remove the hook installed by this script
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const MARKER = "# installed-by: silica hooks:install";

const HOOK = `#!/bin/sh
${MARKER}
# Runs the local merge gate before every push. Skip once with: git push --no-verify
# Note: this checks the working tree as it is, including uncommitted changes, not only the
# commits being pushed. Commit or stash your changes first for an exact result.
exec npm run --silent check
`;

function hooksDir(): string | undefined {
  // Honours core.hooksPath and resolves correctly from linked worktrees.
  try {
    const out = execFileSync("git", ["rev-parse", "--git-path", "hooks"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return resolve(out.trim());
  } catch {
    return undefined;
  }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--remove")) {
    console.error("Usage: npm run hooks:install [-- --remove]");
    process.exitCode = 2;
    return;
  }
  const remove = args.includes("--remove");
  const dir = hooksDir();
  if (dir === undefined) {
    console.error("Not inside a git repository, or git is not on PATH; no hook installed.");
    process.exitCode = 1;
    return;
  }
  const file = join(dir, "pre-push");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const ours = existing?.includes(MARKER) ?? false;

  if (remove) {
    if (ours) {
      rmSync(file);
      console.log(`Removed ${file}`);
    } else {
      console.log("No pre-push hook installed by this script; nothing to remove.");
    }
    return;
  }

  if (existing !== undefined && !ours) {
    console.error(`${file} exists and was not installed by this script; leaving it unchanged.`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, HOOK);
  chmodSync(file, 0o755);
  console.log(`Installed pre-push hook at ${file}`);
}

main();
