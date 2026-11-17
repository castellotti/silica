// The `harness` research adapter: runs an agent harness (Claude Code in print mode, or any program
// that reads a prompt and prints JSON) without a person at it, and reads findings from what it
// prints. The harness is trusted with nothing: its answer is validated against the findings schema
// and every finding then goes through the submit gate. It is started in an empty directory, away
// from the store, and without the environment variables that hold write credentials.

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Clock,
  type Deadline,
  type DeploymentConfig,
  type Finding,
  type HarnessConfig,
  parseFindings,
  type ResearchBrief,
  type Researcher,
} from "@castellotti/core";

const SYSTEM_CLOCK: Clock = { now: () => new Date() };

/** What the child may print before it is stopped. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** From a polite stop to a kill. */
const KILL_AFTER_MS = 2_000;
/** Variables that never reach the child, whatever the deployment names. */
const WITHHELD_PREFIXES = [
  "GITHUB_",
  "GH_",
  "GITLAB_",
  "SILICA_",
  "AWS_",
  "NPM_",
  "GIT_ASKPASS",
  "SSH_AUTH_SOCK",
];
/** Claude Code tools the research run may use: the web, nothing that writes or runs a command. */
const CLAUDE_TOOLS = "WebFetch,WebSearch";

/** The harness could not give an answer; the message says why. */
export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessError";
  }
}

export interface HarnessOptions {
  harness: HarnessConfig;
  /** Environment variable names that hold credentials (see {@link credentialNames}). */
  withhold?: readonly string[];
  /** The environment the child starts from. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
}

/** Names of the environment variables a deployment uses for tokens and keys. */
export function credentialNames(config: DeploymentConfig): string[] {
  const names = config.server.tokens.map((t) => t.env);
  const github = config.credentials.github;
  if (github !== undefined) {
    if ("tokenEnv" in github) names.push(github.tokenEnv);
    else names.push(github.app.idEnv, github.app.keyEnv, github.app.installationEnv);
  }
  const gitlab = config.credentials.gitlab;
  if (gitlab !== undefined) names.push(gitlab.tokenEnv);
  return names;
}

/** The environment for the child: the parent's, without anything that could write to a store. */
export function childEnvironment(
  env: NodeJS.ProcessEnv,
  withhold: readonly string[],
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const named = new Set(withhold.map((n) => n.toUpperCase()));
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (named.has(upper) || WITHHELD_PREFIXES.some((p) => upper.startsWith(p))) continue;
    out[name] = value;
  }
  return out;
}

/** The prompt: what to find, where it may come from, and the shape of the answer. */
export function buildPrompt(brief: ResearchBrief): string {
  const about = brief.key ?? brief.concept;
  const lines = [
    brief.directive,
    "",
    `Knowledge store: ${brief.store}`,
    `Question terms: ${brief.terms.join(" ")}`,
  ];
  if (about !== undefined) lines.push(`The answer belongs to: ${about}`);
  if (brief.nearby.length > 0) lines.push(`Nearby topics in the store: ${brief.nearby.join("; ")}`);
  lines.push(
    "",
    "Sources that may be cited (anything else is refused):",
    JSON.stringify(brief.allowedSources),
    "",
    "Answer with a single JSON object and nothing else, matching this JSON schema:",
    JSON.stringify(brief.findingsSchema),
    'If you find nothing you can cite, answer {"findings":[]}.',
  );
  return `${lines.join("\n")}\n`;
}

/** Claude Code's print-mode arguments (the program name is not included). */
export function claudeArguments(harness: HarnessConfig, schema: object): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--no-session-persistence",
    "--tools",
    CLAUDE_TOOLS,
    "--allowedTools",
    CLAUDE_TOOLS,
    "--permission-mode",
    "dontAsk",
  ];
  if (harness.maxBudgetUsd !== undefined)
    args.push("--max-budget-usd", String(harness.maxBudgetUsd));
  if (harness.maxTurns !== undefined) args.push("--max-turns", String(harness.maxTurns));
  return args;
}

/** Runs the command with `stdin` and resolves with what it printed. */
function run(
  command: readonly string[],
  stdin: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = command;
    if (program === undefined) {
      reject(new HarnessError("No harness command is configured."));
      return;
    }
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Its own process group, so a stop reaches what the harness started too.
      detached: process.platform !== "win32",
    });
    const signalTree = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined)
          process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // already gone
      }
    };
    let stdout = "";
    let stderr = "";
    let size = 0;
    let failure: HarnessError | undefined;
    let killer: NodeJS.Timeout | undefined;
    const stop = (why: HarnessError) => {
      failure ??= why;
      signalTree("SIGTERM");
      killer ??= setTimeout(() => signalTree("SIGKILL"), KILL_AFTER_MS);
    };
    const timer = setTimeout(
      () => stop(new HarnessError("The harness ran out of time and was stopped.")),
      Math.max(1, options.timeoutMs),
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_OUTPUT_BYTES) stop(new HarnessError("The harness printed too much."));
      else stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      clearTimeout(killer);
      reject(
        new HarnessError(
          error.code === "ENOENT"
            ? `The harness command '${program}' was not found.`
            : `The harness could not be started: ${error.message}`,
        ),
      );
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killer);
      if (failure) reject(failure);
      else if (code !== 0) {
        const line = tidy(stderr.trim().split("\n")[0] ?? "");
        reject(
          new HarnessError(
            `The harness exited with ${code === null ? `signal ${signal}` : `code ${code}`}${line ? `: ${line}` : "."}`,
          ),
        );
      } else resolve(stdout);
    });
    child.stdin.end(stdin);
  });
}

/** Untrusted text for an error message: one short line, no control characters. */
export function tidy(text: string): string {
  const clean = Array.from(text.slice(0, 400), (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : ch;
  });
  return clean.join("").trim().slice(0, 200);
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HarnessError(`${what} is not JSON.`);
  }
}

/** Claude Code's `--output-format json` result: the answer is in `structured_output`. */
function claudeAnswer(stdout: string): unknown {
  const result = parseJson(stdout, "The harness output");
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new HarnessError("The harness output is not a result object.");
  }
  const r = result as Record<string, unknown>;
  if (r.is_error === true) {
    const why = typeof r.result === "string" ? tidy(r.result) : "no reason given";
    throw new HarnessError(`The harness reported an error: ${why}`);
  }
  if (r.structured_output === undefined) {
    throw new HarnessError("The harness returned no structured answer.");
  }
  return r.structured_output;
}

export function harnessResearcher(options: HarnessOptions): Researcher {
  const { harness } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const env = childEnvironment(options.env ?? process.env, options.withhold ?? []);
  return {
    async research(brief: ResearchBrief, deadline: Deadline): Promise<Finding[]> {
      const left = deadline.expiresAt - clock.now().getTime();
      if (left <= 0) throw new HarnessError("There is no time left to ask the harness.");
      const command =
        harness.kind === "claude-code"
          ? [...harness.command, ...claudeArguments(harness, brief.findingsSchema)]
          : harness.command;
      const dir = await mkdtemp(join(tmpdir(), "silica-research-"));
      try {
        const stdout = await run(command, buildPrompt(brief), {
          cwd: dir,
          env,
          timeoutMs: Math.min(harness.timeoutMs, left),
        });
        const answer =
          harness.kind === "claude-code"
            ? claudeAnswer(stdout)
            : parseJson(stdout.trim(), "The harness output");
        const parsed = parseFindings(answer);
        if (!parsed.ok) throw new HarnessError(`The harness answer is not valid: ${parsed.error}`);
        return parsed.findings;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
