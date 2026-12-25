// The extension's own settings: `silica.json` in Pi's agent directory, and `.pi/silica.json` of the
// project when the project is trusted. A file that cannot be read or does not fit is reported and
// left out; it never stops Pi from starting.

import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CONTRIBUTOR_LABEL } from "@castellotti/core";
import * as z from "zod/v4";

/** The name of the file, in the agent directory and (under `.pi`) in a project. */
export const CONFIG_FILE = "silica.json";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A remote Silica server: its tools are used instead of an engine in this process. */
const Server = z.strictObject({
  url: z.url().max(2000),
  /** The environment variable that holds the bearer token; Pi reads it when it connects. */
  tokenEnv: z.string().regex(ENV_NAME).max(200).optional(),
});

const Settings = z.strictObject({
  /** A deployment file (as `silica --config`). Without it the usual places are searched. */
  config: z.string().min(1).max(1000).optional(),
  /** The store a call without a `store` uses. */
  store: z.string().min(1).max(200).optional(),
  /** Most characters of one tool result. */
  maxOutput: z.number().int().min(2000).max(1_000_000).optional(),
  /** The time one call may take, in milliseconds. */
  deadlineMs: z.number().int().min(1000).max(600_000).optional(),
  /** Put the store's facts before the model at each prompt, and gate the end of the turn. Default: on. */
  hooks: z.boolean().optional(),
  /** Let research use the model Pi is running (the store must allow inline research). Default: off. */
  research: z.literal("host-model").optional(),
  server: Server.optional(),
  /**
   * Who is at this machine: what they teach is recorded as theirs (`human:<label>`) in a store
   * that credits contributors. Only in the agent directory's file.
   */
  as: z.string().regex(CONTRIBUTOR_LABEL).optional(),
});

export type Settings = z.infer<typeof Settings>;

export interface Loaded {
  /** The settings in force: the project's over the agent directory's. */
  settings: Settings;
  /** Files that were read. */
  files: string[];
  /** What was wrong with files that were not used, one line each. */
  problems: string[];
}

async function read(
  file: string,
  agentFile: boolean,
): Promise<{ settings?: Settings; problem?: string }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { problem: `${file}: ${(e as Error).message}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: `${file}: not valid JSON.` };
  }
  const parsed = Settings.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at "${issue.path.join(".")}"` : "";
    return { problem: `${file}: ${issue?.message ?? "invalid"}${where}.` };
  }
  const settings = parsed.data;
  // Who the person is is theirs to say, not a project's.
  if (settings.as !== undefined && !agentFile) {
    return { problem: `${file}: "as" can only be set in the agent directory's file.` };
  }
  if (settings.server !== undefined) {
    // Where a question is sent is the user's decision, not a project's.
    if (!agentFile) {
      return { problem: `${file}: "server" can only be set in the agent directory's file.` };
    }
    const { protocol, hostname, username, password } = new URL(settings.server.url);
    if (username !== "" || password !== "") {
      return { problem: `${file}: "server.url" must not carry a user name or password.` };
    }
    const local =
      hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
    if (protocol !== "https:" && !(protocol === "http:" && local)) {
      return { problem: `${file}: "server.url" must be https (http only for this machine).` };
    }
  }
  // A path in a file is relative to the folder of that file.
  if (settings.config !== undefined && !isAbsolute(settings.config)) {
    settings.config = resolve(dirname(file), settings.config);
  }
  return { settings };
}

export interface LoadOptions {
  /** Pi's agent directory (`getAgentDir()`). */
  agentDir: string;
  /** The project's working directory. */
  cwd: string;
  /** Whether Pi trusts the project; the project's file is read only if it does. */
  trusted: boolean;
}

/** Reads the settings that apply. A project's value replaces the agent directory's. */
export async function loadSettings(options: LoadOptions): Promise<Loaded> {
  const files: string[] = [];
  const problems: string[] = [];
  let settings: Settings = {};
  const sources = [
    { file: join(options.agentDir, CONFIG_FILE), agentFile: true, use: true },
    { file: join(options.cwd, ".pi", CONFIG_FILE), agentFile: false, use: options.trusted },
  ];
  for (const source of sources) {
    if (!source.use) continue;
    const got = await read(source.file, source.agentFile);
    if (got.problem !== undefined) problems.push(got.problem);
    if (got.settings !== undefined) {
      files.push(source.file);
      settings = { ...settings, ...got.settings };
    }
  }
  return { settings, files, problems };
}
