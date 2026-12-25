// End-to-end: the bundled `silica.mjs`, run with plain `node` in a child process, against copies of
// the fixture store.

import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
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
function silica(
  args: string[],
  cwd = store,
  more: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    SILICA_STATE_DIR: join(root, "state"),
    ...more,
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

  it("submits a person's word with --attested, naming them with --as", async () => {
    const config = join(store, ".silica/config.yaml");
    await replace(config, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
    await replace(config, "attribution: none", "attribution: credit");
    await replace(config, "mode: disabled", "mode: recipe");
    const expires = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const args = [
      "submit",
      "--target",
      "services/service-a",
      "--title",
      "Build server",
      "--value",
      "The build server is in the second rack.",
      "--attested",
      "--expires",
      expires,
      "--attest-ref",
      "chat://team-notes/42",
      "--said",
      "It moved in March.",
      "--json",
    ];
    const stray = await silica([
      "submit",
      "--target",
      "services/service-a",
      "--value",
      "npm run build",
      "--file",
      "snapshots/service-a/README.markdown",
      "--as",
      "alex",
    ]);
    expect(stray.code).toBe(2);
    expect(stray.err).toContain("--as goes with --attested.");
    const anonymous = await silica(args);
    expect(anonymous.code).toBe(1);
    expect(JSON.parse(anonymous.out)).toMatchObject({ reason: "attested-not-permitted" });
    const named = await silica([...args, "--as", "alex"]);
    expect(named.code).toBe(0);
    const result = JSON.parse(named.out);
    expect(result).toMatchObject({ outcome: "accepted", mode: "attested" });
    const file = JSON.stringify(result.storeUpdate.recipe);
    expect(file).toContain("human:alex");
    expect(file).toContain("chat://team-notes/42");
    expect(file).toContain("It moved in March.");
  });

  it("teaches a person's word as a new note, or about a concept, and says where it went", async () => {
    const config = join(store, ".silica/config.yaml");
    await replace(config, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
    await replace(config, "attribution: none", "attribution: credit");
    await replace(config, "mode: disabled", "mode: recipe");
    await appendFile(config, "teach: { folder: notes, expiresDays: 90 }\n");
    const statement = "The build server is in the second rack.";
    const note = await silica([
      "teach",
      statement,
      "--title",
      "Build server",
      "--as",
      "alex",
      "--ref",
      "chat://team-notes/42",
      "--said",
      "It moved in March.",
      "--tags",
      "infra, racks,",
    ]);
    expect(note.code).toBe(0);
    expect(note.out).toMatch(/^Concept: notes\/build-server\nSilica store "\S+": accepted\.\n/);
    expect(note.out).toContain("recorded as a person's word, in a new note (attested until");
    expect(note.out).toContain("Fact: notes/build-server#build-server, a person's word.");
    expect(note.out).toContain("Store update: recipe");
    const about = JSON.parse(
      (
        await silica([
          "teach",
          "Deploys freeze on Fridays.",
          "--about",
          "services/service-a",
          "--title",
          "Deploy freeze",
          "--expires",
          new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
          "--as",
          "alex",
          "--json",
        ])
      ).out,
    );
    expect(about).toMatchObject({ outcome: "accepted", mode: "attested" });
    expect(about.key).toMatch(/^services\/service-a#/);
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
        "silica_promote",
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

  it("lets the client's approval confirm a write when started with --shell claude-code", async () => {
    expect((await silica(["mcp", "--stdio", "--shell", "bogus"])).code).toBe(2);
    expect((await silica(["mcp", "--http", "--shell", "claude-code"])).code).toBe(2);
    const configFile = join(store, ".silica", "config.yaml");
    await writeFile(
      configFile,
      (await readFile(configFile, "utf8")).replace(
        /^write:.*$/m,
        "write: { mode: local, attribution: none, confirm: interactive }",
      ),
    );
    const writeOf = async (extra: string[]) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "mcp", "--stdio", ...extra],
        cwd: store,
        env: { PATH: process.env.PATH ?? "", HOME: root, SILICA_STATE_DIR: join(root, "state") },
        stderr: "pipe",
      });
      const client = new Client({ name: "e2e", version: "0.0.0" });
      await client.connect(transport);
      try {
        const status = await client.callTool({ name: "silica_status", arguments: {} });
        const { stores } = status.structuredContent as {
          stores: Array<{ write?: { allowed: boolean } }>;
        };
        return stores[0]?.write?.allowed;
      } finally {
        await client.close();
      }
    };
    expect(await writeOf([])).toBe(false);
    expect(await writeOf(["--shell", "claude-code"])).toBe(true);
  }, 30_000);

  it("credits what is taught over stdio to the person --as or SILICA_AS names", async () => {
    expect((await silica(["mcp", "--stdio", "--as", "not a label"])).code).toBe(2);
    expect((await silica(["mcp", "--http", "--as", "alex"])).code).toBe(2);
    const badEnv = await silica(["mcp", "--stdio"], store, { SILICA_AS: "alex@example.com" });
    expect(badEnv.code).toBe(2);
    expect(badEnv.err).toContain("SILICA_AS must be a plain label");
    // Over HTTP the variable is not read: the failure here is the port, not the label.
    const http = await silica(["mcp", "--http", "--port", "0x"], store, { SILICA_AS: "a b" });
    expect(http.err).not.toContain("SILICA_AS");
    const config = join(store, ".silica/config.yaml");
    await replace(config, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
    await replace(config, "attribution: none", "attribution: credit");
    await replace(config, "mode: disabled", "mode: recipe");
    const teach = async (extra: string[], env: Record<string, string> = {}) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "mcp", "--stdio", ...extra],
        cwd: store,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          SILICA_STATE_DIR: join(root, "state"),
          ...env,
        },
        stderr: "pipe",
      });
      const client = new Client({ name: "e2e", version: "0.0.0" });
      await client.connect(transport);
      try {
        const r = await client.callTool({
          name: "silica_submit",
          arguments: {
            target: "services/service-a#port",
            value: "service-a listens on port 9090.",
            source: { kind: "attested" },
            ref: "chat://team-notes/7",
            attestExpires: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
          },
        });
        return r.structuredContent as { outcome: string; reason?: string; storeUpdate?: unknown };
      } finally {
        await client.close();
      }
    };
    // An empty setting (a plugin field left blank) names nobody.
    expect(await teach([], { SILICA_AS: "" })).toMatchObject({
      outcome: "refused",
      reason: "attested-not-permitted",
    });
    const named = await teach([], { SILICA_AS: "alex" });
    expect(named).toMatchObject({ outcome: "accepted" });
    expect(JSON.stringify(named.storeUpdate)).toContain("human:alex");
    // The flag wins over the environment.
    const flag = await teach(["--as", "sam"], { SILICA_AS: "alex" });
    expect(JSON.stringify(flag.storeUpdate)).toContain("human:sam");
  }, 30_000);

  it("serves the tools over HTTP with a bearer token, and stops on SIGTERM", async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    const config = join(root, "silica.config.yaml");
    await writeFile(
      config,
      `stores:\n  - { id: main, path: ${store} }\nstate: ${join(root, "state")}\n` +
        "server:\n  bind: 127.0.0.1\n  tokens:\n    - { label: alice, env: TEST_TOKEN }\n",
    );
    const token = "e2e-token-0123456789";
    // No token in the environment: the service refuses to start.
    const missing = await silica(["mcp", "--http", "--config", config, "--port", String(port)]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("TEST_TOKEN");
    const child = spawn(
      process.execPath,
      [bin, "mcp", "--http", "--config", config, "--port", String(port)],
      { env: { PATH: process.env.PATH ?? "", HOME: root, TEST_TOKEN: token } },
    );
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    try {
      for (let i = 0; i < 100 && !stderr.includes("serving"); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(stderr).toContain(`http://127.0.0.1:${port}/mcp`);
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      const url = `http://127.0.0.1:${port}/mcp`;
      const bad = await fetch(url, { method: "POST", body: "{}" });
      expect(bad.status).toBe(401);
      const client = new Client({ name: "e2e-http", version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      const status = await client.callTool({ name: "silica_status", arguments: {} });
      expect(status.structuredContent).toMatchObject({ stores: [{ id: "main" }] });
      await client.close();
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
    expect(stderr).not.toContain(token);
    // A wide bind with no token at all is refused before anything listens.
    const wide = await silica(["mcp", "--http", "--bind", "0.0.0.0", "--port", String(port)]);
    expect(wide.code).toBe(2);
    expect(wide.err).toContain("without a token");
  }, 30_000);
});
