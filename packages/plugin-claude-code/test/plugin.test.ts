// The built plugin directory: its files, that its configuration holds together, and that the
// bundled server it starts serves the tools.

import { execFile } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureCopy } from "../../cli/test/helpers.ts";
import { buildPlugin } from "../scripts/build.ts";

/** The variables Claude Code substitutes in a plugin's configuration. */
const ROOT = "$" + "{CLAUDE_PLUGIN_ROOT}";
const DATA = "$" + "{CLAUDE_PLUGIN_DATA}";

const PACKAGE_DIR = join(import.meta.dirname, "..");
const REPO_ROOT = join(PACKAGE_DIR, "..", "..");

let outer: string;
let plugin: string;

beforeAll(async () => {
  outer = await mkdtemp(join(tmpdir(), "silica-plugin-"));
  plugin = await buildPlugin(join(outer, "silica"));
}, 60_000);

afterAll(async () => {
  await rm(outer, { recursive: true, force: true });
});

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

interface McpServers {
  mcpServers: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      type?: string;
      url?: string;
      headers?: Record<string, string>;
    }
  >;
}

describe("the plugin directory", () => {
  it("has the manifest, the server, the launcher and the skill", async () => {
    const pkg = await json(join(PACKAGE_DIR, "..", "cli", "package.json"));
    const manifest = await json(join(plugin, ".claude-plugin", "plugin.json"));
    expect(manifest.name).toBe("silica");
    expect(manifest.version).toBe(pkg.version);
    for (const file of ["lib/silica.mjs", "bin/silica", "skills/silica/SKILL.md", ".mcp.json"]) {
      await access(join(plugin, file));
    }
    await access(join(plugin, "bin", "silica"), constants.X_OK);
  });

  it("declares every option the server configuration uses, and bundles every path it names", async () => {
    const manifest = (await json(join(plugin, ".claude-plugin", "plugin.json"))) as {
      userConfig: Record<string, { type: string; sensitive?: boolean; required?: boolean }>;
    };
    const text = await readFile(join(plugin, ".mcp.json"), "utf8");
    const used = [...text.matchAll(/\$\{user_config\.([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const key of used) expect(manifest.userConfig).toHaveProperty(key as string);
    // Every option is optional, and the token is the only secret.
    for (const [key, option] of Object.entries(manifest.userConfig)) {
      expect(option.required).not.toBe(true);
      expect(option.sensitive === true).toBe(key === "server_token");
    }
    const { mcpServers } = JSON.parse(text) as McpServers;
    for (const arg of mcpServers.silica?.args ?? []) {
      if (arg.startsWith(`${ROOT}/`)) {
        await access(join(plugin, arg.slice(ROOT.length + 1)));
      }
    }
    // State lives in the plugin's data directory, which survives updates, not in its root.
    expect(mcpServers.silica?.env?.SILICA_STATE_DIR).toBe(`${DATA}/state`);
    expect(mcpServers["silica-remote"]).toMatchObject({ type: "http" });
  });

  it("has a skill that names the tools the server serves", async () => {
    const text = await readFile(join(plugin, "skills", "silica", "SKILL.md"), "utf8");
    expect(text).toMatch(/^---\nname: silica\ndescription: .+\n---\n/);
    for (const tool of ["silica_lookup", "silica_verify", "silica_submit", "silica_status"]) {
      expect(text).toContain(tool);
    }
    expect(text).toContain("unverified");
  });

  it("is the plugin the marketplace at the repository root lists", async () => {
    const market = (await json(join(REPO_ROOT, ".claude-plugin", "marketplace.json"))) as {
      plugins: Array<{ name: string; source: string }>;
    };
    const entry = market.plugins[0];
    expect(market.plugins).toHaveLength(1);
    expect(entry?.name).toBe("silica");
    expect(entry?.source).toBe(`./${relative(REPO_ROOT, join(PACKAGE_DIR, "dist", "silica"))}`);
  });
});

describe("the bundled server and CLI", () => {
  it("runs the launcher, with the store named by the environment", async () => {
    const { root, store } = await fixtureCopy("silica-plugin-cli-");
    try {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(
          join(plugin, "bin", "silica"),
          ["lookup", "service-a port", "--json"],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: root,
              SILICA_STORE_PATH: store,
              SILICA_STATE_DIR: join(root, "state"),
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      });
      expect(JSON.parse(out).facts[0].key).toBe("services/service-a#port");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("serves the tools when started the way .mcp.json starts it", async () => {
    const { root, store } = await fixtureCopy("silica-plugin-mcp-");
    try {
      const { mcpServers } = (await json(join(plugin, ".mcp.json"))) as unknown as McpServers;
      const server = mcpServers.silica;
      const substitute = (s: string, user: Record<string, string>) =>
        s
          .replaceAll(ROOT, plugin)
          .replaceAll(DATA, join(root, "data"))
          .replace(/\$\{user_config\.([A-Za-z0-9_]+)\}/g, (_, key: string) => user[key] ?? "");
      const user = { store_path: store, store_remote: "" };
      const env = Object.fromEntries(
        Object.entries(server?.env ?? {}).map(([k, v]) => [k, substitute(v, user)]),
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: (server?.args ?? []).map((a) => substitute(a, user)),
        cwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: root, ...env },
        stderr: "pipe",
      });
      const client = new Client({ name: "plugin-test", version: "0.0.0" });
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([
          "silica_lookup",
          "silica_status",
          "silica_submit",
          "silica_verify",
        ]);
        const found = (
          await client.callTool({ name: "silica_lookup", arguments: { query: "service-a port" } })
        ).structuredContent as { facts: Array<{ key: string; verdict: { verified: boolean } }> };
        expect(found.facts.find((f) => f.key === "services/service-a#port")?.verdict.verified).toBe(
          true,
        );
      } finally {
        await client.close();
      }
      // The state went to the plugin's data directory, not into the store or the plugin.
      await access(join(root, "data", "state"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
