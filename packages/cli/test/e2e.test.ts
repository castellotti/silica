// End-to-end: the bundled `silica.mjs`, run with plain `node` in a child process, against copies of
// the fixture store.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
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

  it("generates concepts from a file, only with --write, and a second run changes nothing", async () => {
    const file = join(root, "generate.yaml");
    await writeFile(
      file,
      [
        "v: 1",
        "sources:",
        "  - from: { kind: file, dir: snapshots, glob: '**/*.markdown' }",
        "    concept: 'docs/{path}'",
        "",
      ].join("\n"),
    );
    const plain = await silica(["generate", file]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("[NEW] docs/service-b/limits#rate-limiting");
    expect(plain.out).toContain("Nothing was changed. Run again with --write");
    await expect(readFile(join(store, "docs/service-b/limits.md"), "utf8")).rejects.toThrow();

    const written = JSON.parse((await silica(["generate", file, "--write", "--json"])).out);
    expect(written.files).toEqual(["docs/service-a/README.md", "docs/service-b/limits.md"]);
    expect((await silica(["check-store"])).out).toContain("0 errors");
    expect((await silica(["verify", "docs/service-b/limits#payload-size"])).code).toBe(0);

    const again = JSON.parse((await silica(["generate", file, "--write", "--json"])).out);
    expect(again.files).toEqual([]);
    expect(again.ok).toBe(true);
  });

  it("exits 1 when a source cannot be read, and 2 for a bad generate file", async () => {
    const file = join(root, "generate.yaml");
    await writeFile(
      file,
      "v: 1\nsources:\n  - { from: { kind: file, path: snapshots/none.md }, concept: x/none }\n",
    );
    const missing = await silica(["generate", file]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("snapshots/none.md");
    await writeFile(file, "v: 1\nsources: []\n");
    const bad = await silica(["generate", file]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("lists no sources");
    expect((await silica(["generate"])).code).toBe(2);
    expect((await silica(["generate", join(root, "nope.yaml")])).code).toBe(2);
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

  it("runs verify-pr on two revisions of a store repository, and exits 1 on a failed fact", async () => {
    const git = (...args: string[]) =>
      new Promise<void>((done, fail) => {
        execFile(
          "git",
          [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
          { cwd: store, env: { PATH: process.env.PATH ?? "", HOME: root } },
          (error) => (error ? fail(error) : done()),
        );
      });
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-q", "-m", "initial");
    await git("checkout", "-q", "-b", "change");
    await replace(join(store, "services/service-a.md"), "port: 8787", "port: 1");
    await git("commit", "-q", "-am", "hand edit");
    const bad = await silica(["verify-pr", "--base", "main", "--head", "change"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("## Silica check: FAILED");
    const json = await silica(["verify-pr", "--base", "main", "--head", "main", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, facts: [] });
    expect((await silica(["verify-pr", "--base", "main"])).code).toBe(2);
    expect((await silica(["review", "abc"])).code).toBe(2);
  });

  it("submits a value with its source: accepted when the source supports it, rejected when not", async () => {
    const ok = await silica([
      "submit",
      "--target",
      "services/service-a",
      "--title",
      "Build command copy",
      "--value",
      "npm run build",
      "--file",
      "snapshots/service-a/README.markdown",
      "--json",
    ]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({
      outcome: "accepted",
      mode: "derived",
      key: "services/service-a#build-command-copy",
      storeUpdate: { status: "disabled" },
    });
    const bad = await silica([
      "submit",
      "--target",
      "services/service-a",
      "--title",
      "Wrong",
      "--value",
      "The server listens on port 9999.",
      "--file",
      "snapshots/service-a/README.markdown",
    ]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("rejected (not-in-source)");
    expect(bad.out).toContain("9999");
    expect((await silica(["submit", "--target", "x"])).code).toBe(2);
  });

  it("serves the tools over stdio to an MCP client, and exits when the client leaves", async () => {
    expect((await silica(["mcp"])).code).toBe(2);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp", "--stdio"],
      cwd: store,
      env: { PATH: process.env.PATH ?? "", HOME: root, SILICA_STATE_DIR: join(root, "state") },
      stderr: "pipe",
    });
    const client = new Client({ name: "e2e", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "silica_lookup",
        "silica_status",
        "silica_submit",
        "silica_verify",
      ]);
      const lookup = await client.callTool({
        name: "silica_lookup",
        arguments: { query: "service-a port" },
      });
      const found = lookup.structuredContent as {
        facts: Array<{ key: string; verdict: { verified: boolean } }>;
      };
      expect(found.facts.find((f) => f.key === "services/service-a#port")?.verdict.verified).toBe(
        true,
      );
      const status = await client.callTool({ name: "silica_status", arguments: {} });
      expect(JSON.stringify(status.structuredContent)).not.toContain(root);
    } finally {
      await client.close();
    }
  }, 30_000);
});
