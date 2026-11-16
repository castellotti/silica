// Starts the container image against a copy of the fixture store and checks it from outside, the way
// an agent would: /healthz, a refused call without a token, then silica_status and silica_lookup
// over MCP. Needs docker (or set DOCKER=podman).
//
// Usage: node scripts/smoke-container.ts [--build] [--image silica:dev]

import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const run = promisify(execFile);
const docker = process.env.DOCKER ?? "docker";
const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const image = args.includes("--image")
  ? (args[args.indexOf("--image") + 1] ?? "silica:dev")
  : "silica:dev";
const TOKEN = "smoke-token-0123456789abcdef";

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) throw new Error(`smoke test failed: ${what}`);
}

async function main(): Promise<void> {
  if (args.includes("--build"))
    await run(docker, ["build", "-t", image, root], { maxBuffer: 1 << 26 });

  const dir = await mkdtemp(join(tmpdir(), "silica-smoke-"));
  const name = `silica-smoke-${process.pid}`;
  const volume = `${name}-state`;
  try {
    await cp(join(root, "fixtures/store-okf"), join(dir, "store"), { recursive: true });
    await writeFile(
      join(dir, "silica.config.yaml"),
      [
        "stores:",
        "  - { id: main, path: /stores/main }",
        "server:",
        "  tokens:",
        "    - { label: smoke, env: SILICA_TOKEN_SMOKE }",
        "",
      ].join("\n"),
    );
    await run(docker, ["volume", "create", volume]);
    // Read-only root, a tmpfs for /tmp, the store and the config read-only, only /state written.
    await run(docker, [
      "run",
      "-d",
      "--name",
      name,
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "-v",
      `${volume}:/state`,
      "-v",
      `${join(dir, "silica.config.yaml")}:/config/silica.config.yaml:ro`,
      "-v",
      `${join(dir, "store")}:/stores/main:ro`,
      "-e",
      `SILICA_TOKEN_SMOKE=${TOKEN}`,
      "-p",
      "127.0.0.1::8787",
      image,
    ]);
    const mapped =
      (await run(docker, ["port", name, "8787/tcp"])).stdout.trim().split("\n")[0] ?? "";
    const port = mapped.slice(mapped.lastIndexOf(":") + 1);
    const base = `http://127.0.0.1:${port}`;

    let healthy = false;
    for (let i = 0; i < 100 && !healthy; i++) {
      healthy = await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      );
      if (healthy) break;
      const running = (await run(docker, ["inspect", "--format", "{{.State.Running}}", name]))
        .stdout;
      if (running.trim() !== "true") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!healthy) console.error((await run(docker, ["logs", name])).stderr);
    check(healthy, "/healthz answers");

    const bare = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    check(bare.status === 401, "a call without a token is refused (401)");

    const client = new Client({ name: "smoke", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
    try {
      const status = (await client.callTool({ name: "silica_status", arguments: {} }))
        .structuredContent as { stores: Array<{ id: string; state: string }> };
      check(
        status.stores[0]?.id === "main" && status.stores[0].state === "available",
        "silica_status lists the store",
      );
      const lookup = (
        await client.callTool({
          name: "silica_lookup",
          arguments: { query: "service-a port" },
        })
      ).structuredContent as { facts: Array<{ key: string; verdict: { verified: boolean } }> };
      const port8787 = lookup.facts.find((f) => f.key === "services/service-a#port");
      check(port8787?.verdict.verified === true, "silica_lookup answers with a verified fact");
    } finally {
      await client.close();
    }

    const health = (
      await run(docker, ["inspect", "--format", "{{.State.Health.Status}}", name])
    ).stdout.trim();
    console.log(`info container health: ${health}`);
    const logs = (await run(docker, ["logs", name])).stderr;
    check(!logs.includes(TOKEN), "the token is not in the logs");
    check(!logs.includes("service-a port"), "the query is not in the logs");
    console.log("smoke test passed");
  } finally {
    await run(docker, ["rm", "-f", name]).catch(() => undefined);
    await run(docker, ["volume", "rm", "-f", volume]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
