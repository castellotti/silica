import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfig, ResearchBrief } from "@castellotti/core";
import { buildBrief } from "@castellotti/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildPrompt,
  childEnvironment,
  claudeArguments,
  credentialNames,
  Engine,
  HarnessError,
  harnessResearcher,
  loadDeploymentConfig,
} from "../src/index.ts";

// A stub harness: a node script whose behaviour is chosen by its first argument. It records what
// it was given in the file named by STUB_LOG.
const STUB = `
const fs = require("node:fs");
const mode = process.argv[2];
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  if (process.env.STUB_LOG) {
    fs.writeFileSync(process.env.STUB_LOG, JSON.stringify({
      argv: process.argv.slice(2), input, cwd: process.cwd(),
      env: { GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null, MY_TOKEN: process.env.MY_TOKEN ?? null,
             KEEP: process.env.KEEP ?? null, SILICA_X: process.env.SILICA_X ?? null },
    }));
  }
  const finding = { value: "port 8787", source: { kind: "http", url: "https://docs.example.com/a" } };
  if (mode === "ok") console.log(JSON.stringify({ findings: [finding] }));
  else if (mode === "claude") console.log(JSON.stringify({ type: "result", is_error: false, structured_output: { findings: [finding] } }));
  else if (mode === "claude-error") console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in" }));
  else if (mode === "claude-none") console.log(JSON.stringify({ type: "result", is_error: false, result: "text" }));
  else if (mode === "empty") console.log(JSON.stringify({ findings: [] }));
  else if (mode === "attested") console.log(JSON.stringify({ findings: [{ value: "x", source: { kind: "attested", by: "me" } }] }));
  else if (mode === "prose") console.log("Here is what I found: port 8787");
  else if (mode === "fail") { console.error("boom: no network"); process.exit(3); }
  else if (mode === "hang") setInterval(() => {}, 1000);
});
`;

let dir: string;
let stub: string;
let log: string;
const brief: ResearchBrief = buildBrief({
  store: "docs",
  gapId: "gap1",
  terms: ["servic", "port"],
  concept: "services/service-a",
  key: "services/service-a#port",
  nearby: ["Service B"],
  allow: [{ kind: "http", host: "docs.example.com" }],
});
const far = { expiresAt: Date.now() + 60_000 };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "silica-harness-test-"));
  stub = join(dir, "stub.cjs");
  log = join(dir, "log.json");
  await writeFile(stub, STUB);
  await chmod(stub, 0o644);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

function harness(mode: string, extra: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    kind: "command",
    command: [process.execPath, stub, mode],
    timeoutMs: 20_000,
    ...extra,
  };
}

function researcher(config: HarnessConfig, env: NodeJS.ProcessEnv = {}) {
  return harnessResearcher({
    harness: config,
    withhold: ["MY_TOKEN"],
    env: { PATH: process.env.PATH, STUB_LOG: log, ...env },
  });
}

describe("harnessResearcher with a command", () => {
  it("sends the prompt on stdin and returns the findings it prints", async () => {
    const findings = await researcher(harness("ok")).research(brief, far);
    expect(findings).toEqual([
      { value: "port 8787", source: { kind: "http", url: "https://docs.example.com/a" } },
    ]);
    const seen = JSON.parse(await readFile(log, "utf8"));
    expect(seen.input).toContain("port");
    expect(seen.input).toContain("docs.example.com");
    expect(seen.input).toContain("services/service-a#port");
    expect(seen.input).toContain("findings");
  });

  it("returns no findings when the harness found none", async () => {
    expect(await researcher(harness("empty")).research(brief, far)).toEqual([]);
  });

  it("never passes write credentials, and starts in an empty directory", async () => {
    const env = { GITHUB_TOKEN: "ghp_x", MY_TOKEN: "secret", SILICA_X: "1", KEEP: "yes" };
    await researcher(harness("ok"), env).research(brief, far);
    const seen = JSON.parse(await readFile(log, "utf8"));
    expect(seen.env).toEqual({ GITHUB_TOKEN: null, MY_TOKEN: null, SILICA_X: null, KEEP: "yes" });
    expect(seen.cwd).toContain("silica-research-");
  });

  it("refuses output that is not JSON", async () => {
    await expect(researcher(harness("prose")).research(brief, far)).rejects.toThrow(/not JSON/);
  });

  it("refuses an answer that is not valid findings, whole", async () => {
    await expect(researcher(harness("attested")).research(brief, far)).rejects.toThrow(
      /not valid.*attested/,
    );
  });

  it("reports a non-zero exit with the first line of its error", async () => {
    const error = await researcher(harness("fail"))
      .research(brief, far)
      .catch((e) => e);
    expect(error).toBeInstanceOf(HarnessError);
    expect(error.message).toMatch(/exited with code 3: boom: no network/);
  });

  it("stops a harness that outlives its time", async () => {
    const started = Date.now();
    await expect(
      researcher(harness("hang", { timeoutMs: 1_000 })).research(brief, far),
    ).rejects.toThrow(/ran out of time/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("is bounded by the deadline it is given, not only by its own timeout", async () => {
    const soon = { expiresAt: Date.now() + 1_000 };
    await expect(researcher(harness("hang")).research(brief, soon)).rejects.toThrow(
      /ran out of time/,
    );
    await expect(
      researcher(harness("ok")).research(brief, { expiresAt: Date.now() - 1 }),
    ).rejects.toThrow(/no time left/);
  });

  it("says when the command does not exist", async () => {
    const config: HarnessConfig = {
      kind: "command",
      command: [join(dir, "nope")],
      timeoutMs: 5_000,
    };
    await expect(researcher(config).research(brief, far)).rejects.toThrow(/was not found/);
  });
});

describe("harnessResearcher with Claude Code", () => {
  const claude = (mode: string, extra: Partial<HarnessConfig> = {}): HarnessConfig => ({
    kind: "claude-code",
    command: [process.execPath, stub, mode],
    timeoutMs: 20_000,
    ...extra,
  });

  it("passes print-mode flags with the schema and reads structured_output", async () => {
    const findings = await researcher(
      claude("claude", { maxBudgetUsd: 0.5, maxTurns: 8 }),
    ).research(brief, far);
    expect(findings).toHaveLength(1);
    const { argv } = JSON.parse(await readFile(log, "utf8"));
    expect(argv.slice(0, 1)).toEqual(["claude"]);
    expect(argv).toContain("-p");
    expect(argv.slice(argv.indexOf("--output-format"))[1]).toBe("json");
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1])).toEqual(brief.findingsSchema);
    expect(argv[argv.indexOf("--max-budget-usd") + 1]).toBe("0.5");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("8");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("WebFetch,WebSearch");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(argv).toContain("--no-session-persistence");
  });

  it("reports an error result", async () => {
    await expect(researcher(claude("claude-error")).research(brief, far)).rejects.toThrow(
      /reported an error: Not logged in/,
    );
  });

  it("reports a result without a structured answer", async () => {
    await expect(researcher(claude("claude-none")).research(brief, far)).rejects.toThrow(
      /no structured answer/,
    );
  });
});

describe("helpers", () => {
  it("withholds named variables and credential prefixes, keeps the rest", () => {
    const env = childEnvironment(
      {
        PATH: "/bin",
        gh_token: "a",
        GITHUB_TOKEN: "b",
        GITLAB_TOKEN: "c",
        SILICA_TOKEN: "d",
        X: "e",
        ANTHROPIC_API_KEY: "k",
      },
      ["X"],
    );
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "k" });
  });

  it("names the deployment's credential variables", () => {
    const base = {
      server: { bind: "x", port: 1, tokens: [{ label: "a", env: "TOKEN_A" }] },
      credentials: { github: { app: { idEnv: "ID", keyEnv: "KEY", installationEnv: "INST" } } },
    };
    expect(credentialNames(base as never)).toEqual(["TOKEN_A", "ID", "KEY", "INST"]);
    expect(
      credentialNames({ ...base, credentials: { github: { tokenEnv: "T" } } } as never),
    ).toEqual(["TOKEN_A", "T"]);
  });

  it("builds a prompt with the terms, target, sources and schema", () => {
    const prompt = buildPrompt(brief);
    expect(prompt).toContain("servic port");
    expect(prompt).toContain("services/service-a#port");
    expect(prompt).toContain("Service B");
    expect(prompt).toContain('"host":"docs.example.com"');
    expect(prompt).toContain('{"findings":[]}');
  });

  it("builds Claude Code arguments without a budget by default", () => {
    const args = claudeArguments(harness("x", { kind: "claude-code" }), { type: "object" });
    expect(args).not.toContain("--max-budget-usd");
    expect(args).not.toContain("--max-turns");
  });
});

describe("the configured harness", () => {
  async function engineFor(research: string): Promise<Engine> {
    const root = await mkdtemp(join(dir, "deploy-"));
    await writeFile(join(root, "silica.config.yaml"), `state: state\nresearch:\n${research}`);
    return Engine.start({ ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))) });
  }

  it("is the researcher when research.adapter is harness", async () => {
    const engine = await engineFor(
      `  adapter: harness\n  harness: { kind: command, command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(stub)}, ok] }\n`,
    );
    expect(engine.canResearch).toBe(true);
    engine.close();
  });

  it("is absent when the adapter is none", async () => {
    const engine = await engineFor("  adapter: none\n");
    expect(engine.canResearch).toBe(false);
    engine.close();
  });
});
