import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILE, createSilicaExtension, loadSettings, SERVER_NAME } from "../src/index.ts";

let root: string;
let agentDir: string;
let cwd: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "silica-pi-config-"));
  agentDir = join(root, "agent");
  cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const agentFile = (value: unknown) =>
  writeFile(join(agentDir, CONFIG_FILE), typeof value === "string" ? value : JSON.stringify(value));
const projectFile = (value: unknown) =>
  writeFile(
    join(cwd, ".pi", CONFIG_FILE),
    typeof value === "string" ? value : JSON.stringify(value),
  );

describe("loadSettings", () => {
  it("is empty when there are no files", async () => {
    expect(await loadSettings({ agentDir, cwd, trusted: true })).toEqual({
      settings: {},
      files: [],
      problems: [],
    });
  });

  it("lets the project's file replace the agent directory's, field by field", async () => {
    await agentFile({ store: "main", maxOutput: 5000 });
    await projectFile({ store: "docs" });
    const loaded = await loadSettings({ agentDir, cwd, trusted: true });
    expect(loaded.settings).toEqual({ store: "docs", maxOutput: 5000 });
    expect(loaded.files).toHaveLength(2);
  });

  it("does not read the project's file unless the project is trusted", async () => {
    await agentFile({ store: "main" });
    await projectFile({ store: "docs", config: "evil.yaml" });
    const loaded = await loadSettings({ agentDir, cwd, trusted: false });
    expect(loaded.settings).toEqual({ store: "main" });
    expect(loaded.files).toEqual([join(agentDir, CONFIG_FILE)]);
  });

  it("resolves a deployment file against the folder of the file that names it", async () => {
    await agentFile({ config: "../silica.config.yaml" });
    await projectFile({ config: "ops/silica.yaml" });
    expect((await loadSettings({ agentDir, cwd, trusted: false })).settings.config).toBe(
      join(root, "silica.config.yaml"),
    );
    expect((await loadSettings({ agentDir, cwd, trusted: true })).settings.config).toBe(
      join(cwd, ".pi", "ops", "silica.yaml"),
    );
  });

  it("takes a server from the agent directory only", async () => {
    await projectFile({ server: { url: "https://silica.example/mcp" } });
    const loaded = await loadSettings({ agentDir, cwd, trusted: true });
    expect(loaded.settings.server).toBeUndefined();
    expect(loaded.problems[0]).toMatch(/"server" can only be set in the agent directory/);
  });

  it("takes who the person is from the agent directory only, as a plain label", async () => {
    await agentFile({ as: "alex" });
    expect((await loadSettings({ agentDir, cwd, trusted: true })).settings.as).toBe("alex");
    await projectFile({ as: "sam" });
    const project = await loadSettings({ agentDir, cwd, trusted: true });
    expect(project.settings.as).toBe("alex");
    expect(project.problems[0]).toMatch(/"as" can only be set in the agent directory/);
    const untrusted = await loadSettings({ agentDir, cwd, trusted: false });
    expect(untrusted.settings.as).toBe("alex");
    expect(untrusted.problems).toEqual([]);
    await agentFile({ as: "alex@example.com" });
    expect((await loadSettings({ agentDir, cwd, trusted: false })).problems).toHaveLength(1);
  });

  it("reports a file it cannot use, and goes on without it", async () => {
    await agentFile("{ not json");
    await projectFile({ maxOutput: 10 });
    const loaded = await loadSettings({ agentDir, cwd, trusted: true });
    expect(loaded.settings).toEqual({});
    expect(loaded.problems).toHaveLength(2);
    expect(loaded.problems[0]).toMatch(/not valid JSON/);
    expect(loaded.problems[1]).toMatch(/maxOutput/);
  });

  it("rejects a key it does not know", async () => {
    await agentFile({ stor: "main" });
    const loaded = await loadSettings({ agentDir, cwd, trusted: false });
    expect(loaded.problems[0]).toMatch(/stor/);
  });

  it("accepts https servers and this machine over http, and nothing else", async () => {
    for (const [url, ok] of [
      ["https://silica.example/mcp", true],
      ["http://localhost:8787/mcp", true],
      ["http://127.0.0.1:8787/mcp", true],
      ["http://127.0.0.2:8787/mcp", true],
      ["https://user:pw@silica.example/mcp", false],
      ["http://silica.example/mcp", false],
      ["ftp://silica.example/mcp", false],
    ] as const) {
      await agentFile({ server: { url } });
      const loaded = await loadSettings({ agentDir, cwd, trusted: false });
      expect(loaded.settings.server !== undefined, url).toBe(ok);
    }
  });

  it("names only an environment variable for the token, never the token", async () => {
    await agentFile({ server: { url: "https://silica.example/mcp", tokenEnv: "not a name" } });
    expect((await loadSettings({ agentDir, cwd, trusted: false })).problems).toHaveLength(1);
  });
});

/** The parts of Pi's extension API the extension calls while loading. */
function recorder() {
  const calls = {
    tools: [] as string[],
    commands: [] as string[],
    servers: [] as Array<{ name: string; config: Record<string, unknown> }>,
    events: [] as string[],
  };
  const pi = {
    registerTool: (tool: { name: string }) => calls.tools.push(tool.name),
    registerCommand: (name: string) => calls.commands.push(name),
    registerMcpServer: (name: string, config: Record<string, unknown>) =>
      calls.servers.push({ name, config }),
    on: (event: string) => calls.events.push(event),
  } as unknown as ExtensionAPI;
  return { calls, pi };
}

describe("a server in the settings", () => {
  it("is registered with Pi's MCP support, directly exposed, and the extension adds no tools", async () => {
    await agentFile({ server: { url: "https://silica.example/mcp", tokenEnv: "SILICA_TOKEN" } });
    const { calls, pi } = recorder();
    await createSilicaExtension({ agentDir })(pi);
    expect(calls.servers).toEqual([
      {
        name: SERVER_NAME,
        config: expect.objectContaining({
          url: "https://silica.example/mcp",
          exposure: "direct",
          // Pi reads the variable when it connects; the token itself is never in the settings.
          headers: { Authorization: "Bearer $" + "{SILICA_TOKEN}" },
        }),
      },
    ]);
    expect(calls.tools).toEqual([]);
    expect(calls.commands).toEqual(["silica"]);
  });

  it("is left out when there is none: its own tools are registered instead", async () => {
    const { calls, pi } = recorder();
    await createSilicaExtension({ agentDir })(pi);
    expect(calls.servers).toEqual([]);
    expect(calls.tools).toEqual([
      "silica_lookup",
      "silica_verify",
      "silica_submit",
      "silica_propose",
      "silica_promote",
      "silica_status",
    ]);
    expect(calls.commands).toEqual(["silica"]);
    expect(calls.events).toContain("session_shutdown");
  });
});
