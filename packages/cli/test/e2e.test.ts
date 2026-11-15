// End-to-end: the bundled `silica.mjs`, run with plain `node` in a child process, against copies of
// the fixture store.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  it("keeps a registry: add two stores, search both, pick one with the default", async () => {
    // The helper runs with HOME=root, so the registry is ~/.config/silica under the test root.
    const other = join(root, "other");
    await mkdir(join(other, ".silica"), { recursive: true });
    await writeFile(join(other, ".silica", "config.yaml"), "format: okf\n");
    await writeFile(
      join(other, "note.md"),
      "---\ntype: Note\ntitle: Port notes\n---\n\nThe port is 1.\n",
    );
    expect((await silica(["store", "add", "main", "--path", store], root)).code).toBe(0);
    expect((await silica(["store", "add", "other", "--path", other], root)).code).toBe(0);
    const both = await silica(["lookup", "port", "--json"], root);
    expect(both.code).toBe(0);
    expect(JSON.parse(both.out).stores.map((s: { id: string }) => s.id)).toEqual(["main", "other"]);
    expect((await silica(["store", "use", "other"], root)).code).toBe(0);
    const one = await silica(["lookup", "port", "--json"], root);
    expect(JSON.parse(one.out)).toMatchObject({ store: "other" });
    const registry = await readFile(join(root, ".config", "silica", "registry.yaml"), "utf8");
    expect(registry).toContain('active: "other"');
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

  it("pins: reports without --write, writes with it, and a second run changes nothing", async () => {
    const path = join(store, "services/service-b.md");
    const before = await readFile(path, "utf8");
    const plain = await silica(["pin", "--all"]);
    expect(plain).toMatchObject({ code: 0 });
    expect(plain.out).toContain("[PIN] services/service-b#rate-limit (pinned)");
    expect(plain.out).toContain("Nothing was changed. Run again with --write");
    expect(await readFile(path, "utf8")).toBe(before);

    const written = await silica(["pin", "--all", "--derived", "--write", "--json"]);
    expect(written.code).toBe(0);
    const report = JSON.parse(written.out);
    expect(report.files).toEqual(["services/service-a.md", "services/service-b.md"]);
    expect(report.facts.filter((f: { written: boolean }) => f.written)).toHaveLength(4);
    const once = await readFile(path, "utf8");
    expect(once).not.toBe(before);
    expect((await silica(["verify", "--all"])).code).toBe(0);
    expect((await silica(["check-store"])).out).toContain("0 errors");

    const again = JSON.parse(
      (await silica(["pin", "--all", "--derived", "--write", "--json"])).out,
    );
    expect(again.files).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(once);
  });

  it("exits 1 when a named fact cannot be pinned, and 2 for a usage mistake", async () => {
    const refused = await silica(["pin", "services/service-b#retention"]);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("[NOT PINNED] services/service-b#retention");
    expect((await silica(["pin"])).code).toBe(2);
    expect((await silica(["pin", "--all", "services/service-b#rate-limit"])).code).toBe(2);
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
