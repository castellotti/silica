// End-to-end: the bundled `silica.mjs`, run with plain `node` in a child process, against copies of
// the fixture store.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.ts";
import { fixtureCopy, replace } from "./helpers.ts";

let binDir: string;
let bin: string;
let root: string;
let store: string;

beforeAll(async () => {
  binDir = await mkdtemp(join(tmpdir(), "silica-bin-"));
  bin = await bundle(join(binDir, "silica.mjs"));
}, 60_000);

afterAll(async () => {
  await rm(binDir, { recursive: true, force: true });
});

beforeEach(async () => {
  ({ root, store } = await fixtureCopy("silica-e2e-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Runs the bundle with a clean environment: only PATH, HOME and the state directory. */
function silica(args: string[], cwd = store): Promise<{ code: number; out: string; err: string }> {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    SILICA_STATE_DIR: join(root, "state"),
  };
  return new Promise((done) => {
    execFile(process.execPath, [bin, ...args], { cwd, env }, (error, out, err) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      done({ code, out, err });
    });
  });
}

describe("the bundled CLI", () => {
  it("is one executable file that reports the package version", async () => {
    const pkg = JSON.parse(
      await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(await readFile(bin, "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/);
    expect(await silica(["--version"])).toMatchObject({ code: 0, out: `${pkg.version}\n` });
  });

  it("creates a store and checks it", async () => {
    const created = await silica(["init", "fresh"], root);
    expect(created.code).toBe(0);
    expect(await silica(["check-store", join(root, "fresh")])).toMatchObject({ code: 0 });
  });

  it("runs verify --all as a drift check: 0 while sources agree, 1 after one changes", async () => {
    const clean = await silica(["verify", "--all", "--json"]);
    expect(clean.code).toBe(0);
    expect(JSON.parse(clean.out)).toMatchObject({ ok: true, unknown: [] });

    await replace(join(store, "snapshots/service-a/config.json"), "8787", "9090");
    const drifted = await silica(["verify", "--all"]);
    expect(drifted.code).toBe(1);
    expect(drifted.out).toContain("[UNVERIFIED: source changed]");
  });

  it("answers a lookup as JSON and lists the gap it records", async () => {
    const result = await silica(["lookup", "service-a port", "--limit", "1", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ store: "main", coverage: "covered" });

    expect((await silica(["lookup", "billing", "owner"])).code).toBe(0);
    const gaps = JSON.parse((await silica(["gaps", "list", "--json"])).out);
    expect(gaps).toMatchObject([{ store: "main", status: "open", count: 1 }]);
    const status = JSON.parse((await silica(["status", "--json"])).out);
    expect(status.lookups.total).toBe(2);
  });

  it("exits 2 with a message when no store is found", async () => {
    const result = await silica(["status"], root);
    expect(result.code).toBe(2);
    expect(result.err).toContain("No Silica configuration was found");
  });
});
