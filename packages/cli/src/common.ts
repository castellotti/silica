// What every command shares: the process surroundings, exit codes, argument parsing and output.

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Confirmer, MAX_SUBMIT_VALUE, type Researcher, type Shell } from "@castellotti/core";
import {
  Engine,
  type FoundDeployment,
  findDeployment,
  type LoadedConfig,
  type ScopeDefaults,
} from "@castellotti/runtime";

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Reads all of standard input; only commands that take input on stdin (`hook`) call it. */
  stdin?: () => Promise<string>;
  /** A research adapter to use as the configured one; for tests and for embedding. */
  researcher?: Researcher;
}

/** Exit codes. */
export const EXIT = {
  ok: 0,
  /** A check found a problem (`verify`, `check-store`). */
  failed: 1,
  /** The command could not run (usage, configuration, unreadable store). */
  error: 2,
} as const;

export const USAGE = `Usage: silica <command> [options]

Commands:
  init <dir> [--title <text>]     Create a minimal store in <dir>.
  check-store [<dir>]             Check a store against the OKF and Silica rules.
  lookup <query> [--limit <n>]    Search the store(s) and check each fact found. With several
         [--within <prefix>]...   stores and no default, every available store is searched.
         [--also <query>]...
                                  --within (repeatable) confines it to concepts under a path
                                  prefix, e.g. --within turns/abc/. --also <query>
                                  (repeatable) adds a search answered in the same call; each
                                  fact then says which search found it. Put -- before a query
                                  word that starts with -.
  verify <fact-key>... | --all    Check facts against their sources now. Exit code 1 if any
         [--deadline <ms>]        fact is not verified or validly attested.
  pin <fact-key>... | --all       Compute the pin of facts from their sources and report it with
      [--derived] [--write]       the term check. Without --write nothing is changed; with it the
                                  pins are written into the store's files (no commit). Derived
                                  facts are only compared unless --derived. Exit code 1 if any
                                  fact could not be pinned.
  generate <generate.yaml>        Build concepts from the sources the file declares: one concept
           [--write]              per document, a derived fact per section, with pins. Without
                                  --write nothing is changed; with it the files are written (no
                                  commit). Exit code 1 if a source or fact could not be generated.
  verify-pr --base <rev> --head <rev> [--repo <dir>] [--prefix <dir>] [--markdown <file>]
                                  The independent check of a store change: derive each changed
                                  fact again from its source (no cache), flag changes outside
                                  facts, check commit messages for privacy. Exit code 1 if any
                                  fact fails. Never merges anything.
  review <pr> [--post] [--approve] [--merge] [--override "<reason>"]
                                  Run verify-pr on a pull request of the store's repository. --post
                                  publishes the report (comment, commit status, label); --merge
                                  merges only a change fit to merge, unless --override gives a
                                  reason, which is written to the pull request. Uses the GitHub API
                                  with SILICA_GITHUB_TOKEN or GITHUB_TOKEN, else the gh command.
                                  GitLab remotes (gitlab.com, or hosts in SILICA_GITLAB_HOSTS):
                                  SILICA_GITLAB_TOKEN or GITLAB_TOKEN, else the glab command (--glab <path>).
  review --watch [--merge] [--once] [--interval <seconds>]
                                  The reviewer process: check each open silica/* pull request once
                                  per head commit, publish the report, merge what is fit if asked.
  submit --target <fact-key|concept> (--value <text> | --value-file <file>)
         (--url <url> | --file <path> | --git <repo> --path <p> [--ref <r>]
          | --attested --expires <YYYY-MM-DD> --as <label>
            [--attest-ref <ref>] [--said <words>])
         [--extract <json>] [--title <t>] [--gap <id>] [--deadline <ms>]
                                  Offer a value and the source it was found in. Silica fetches the
                                  source itself; a value the source supports (exactly, or by its
                                  terms) becomes a fact and is proposed to the store, otherwise it
                                  is rejected with what is missing. Exit code 1 if not accepted.
                                  --attested records a person's word instead (stores that allow
                                  it): --as names them (human:<label>), --attest-ref where they
                                  said it (never fetched), --said their words, stored verbatim.
  teach "<statement>" --as <label> (--about <concept|fact-key> [--title <t>] | --title <t>)
        [--ref <ref>] [--said <words>] [--expires <YYYY-MM-DD>] [--tags a,b] [--deadline <ms>]
                                  Record what a person knows as their word (an attested
                                  submission; stores that allow it): in the concept or fact
                                  --about names (--title titles a new fact there), or as a new
                                  note titled --title in the folder the store's teach policy
                                  names. --as names the person
                                  (human:<label>), --ref where they said it (never fetched),
                                  --said their words. --expires defaults to the policy's length.
                                  Never served as checked. Exit code 1 if not accepted.
  propose <fact-key> --repo <url> --path <file.md> (--append <heading> | --replace <heading>)
          (--text <text> | --text-file <file>) [--level <n>] [--ref <branch>] [--store <id>]
          [--deadline <ms>]
                                  Propose a person's attested fact to the repository it is about
                                  (one the deployment's upstream.repos lists): add a section
                                  (--append) or replace the text under one (--replace) in a
                                  markdown file, with the text you give. Silica reads the file
                                  and proposes the edit only if the section holds the fact's
                                  value. Running the command is the confirmation a store's
                                  write.confirm asks for. Exit code 1 if it was not proposed.
  promote <fact-key> [--url <url> | --file <path> | --git <repo> --path <path> [--ref <ref>]]
          [--extract <json>] [--store <id>] [--deadline <ms>]
                                  Check a person's attested fact against a source from now on,
                                  once the source holds its value (typically after a proposal
                                  made with propose was merged). Without a source: the file and
                                  section Silica proposed it to. Silica reads the source itself;
                                  only if it holds the value is the store change proposed. A
                                  source the store does not allow is refused with the rule that
                                  would allow it. Exit code 1 if it was not accepted.
  mcp --stdio [--max-output <chars>] [--shell cli|claude-code] [--as <label>]
                                  Serve the tools silica_lookup, silica_verify, silica_submit,
                                  silica_promote and silica_status (and silica_propose when
                                  upstream.repos lists repositories) to an MCP client on
                                  stdin/stdout. Results longer than
                                  the limit (default 32000; or SILICA_MCP_MAX_OUTPUT) are cut, with
                                  a note. Nothing else is printed to stdout. With --shell claude-code
                                  (the plugin does this) the client's own approval of a tool call
                                  counts as the confirmation a store's write.confirm asks for.
                                  --as (or SILICA_AS) names the person at this machine, so what
                                  they teach is recorded as theirs (human:<label>) where the store
                                  credits contributors; without it nobody is credited and an
                                  attested submission is refused.
  mcp --http [--bind <addr>] [--port <n>] [--max-output <chars>] [--deadline <ms>]
             [--max-body <bytes>] [--max-concurrent <n>] [--allow-origins <host,host>]
                                  The same tools as a network service (Streamable HTTP at /mcp,
                                  GET /healthz). Address and port come from server.bind and
                                  server.port of the deployment unless given. Callers send
                                  'Authorization: Bearer <token>'; the tokens are read from the
                                  environment variables server.tokens names, and a label is the
                                  caller's contributor name. Without a token only a loopback address
                                  is served. Writes as a bot, never asking. Logs go to stderr.
  hook user-prompt-submit|post-tool-use|stop
                                  What Claude Code runs on its events (the plugin's hooks.json does
                                  this); the event JSON is read from stdin. Prints at most one JSON
                                  answer and always exits 0. Never writes to a store.
  gaps list [--status <status>]   List recorded knowledge gaps.
  research run [--limit <n>] [--deadline <ms>]
                                  Work through the open gaps with the configured research adapter
                                  (research.adapter in the deployment file; with 'none' there is
                                  nothing to run). Each finding goes through the same gate as
                                  'submit': Silica fetches the cited source itself and writes only
                                  what it supports. A source on a host the store does not allow
                                  leaves the gap as needs-allowlist, naming the host.
  status                          Show the stores (with how their attested facts stand),
                                  directories, state directory, counters and the repositories
                                  upstream proposals go to.
  store add <id> [--path <dir> | --remote <url>] [--branch <name>]
                                  Add a store to your registry. With neither flag the store is
                                  taken from a directory that lists it.
  store list                      List stores and the stores directories list.
  store use <id>                  Make a registered store the default.
  store remove <id>               Remove a store from your registry.
  store which                     Show which store(s) a lookup without --store uses.
  directory add <remote> [--branch <name>] [--auto-clone]
                                  Subscribe to a directory of stores.
  directory list                  List your directories and their state.
  directory remove <remote> [--branch <name>]
                                  Unsubscribe from a directory.

Options:
  --config <file>   Deployment file. Without it: SILICA_CONFIG, ./silica.config.yaml, the
                    SILICA_STORE_* variables, your registry, or the store around the
                    working directory.
  --store <id>      Store to use. Without it: SILICA_STORE, ./.silica.yaml, the registry's
                    default, the only store; with several, lookup searches them all.
  --json            Print a JSON report.
  -h, --help        Show this help.
  --version         Show the version.

Exit codes: 0 success; 1 a check found a problem; 2 the command could not run.
`;

/** A mistake in the command line. */
export class UsageError extends Error {}

export type Values = Record<string, string | boolean | undefined>;

const COMMON = {
  config: { type: "string" },
  store: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export type Spec = Record<
  string,
  { type: "string" | "boolean"; short?: string; multiple?: boolean }
>;

export function parse(args: readonly string[], extra: Spec = {}) {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: { ...COMMON, ...extra },
      allowPositionals: true,
      strict: true,
    });
    return { values: values as Values, positionals };
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

/** The values of a repeatable option (`multiple: true`), which {@link Values} does not type. */
export function repeated(values: Values, name: string): string[] | undefined {
  const value: unknown = values[name];
  return Array.isArray(value) ? (value as string[]) : undefined;
}

/** Prints the help and returns true if `--help` was given. */
export function helped(values: Values, io: Io): boolean {
  if (values.help) io.stdout(USAGE);
  return values.help === true;
}

export function print(io: Io, values: Values, report: unknown, text: () => string): void {
  io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : text());
}

/** A text file a flag names, relative to the working directory, of at most a value's size. */
export async function readTextFile(io: Io, name: string): Promise<string> {
  const file = resolve(io.cwd, name);
  const info = await stat(file).catch(() => {
    throw new UsageError(`Cannot read ${name}.`);
  });
  if (!info.isFile() || info.size > MAX_SUBMIT_VALUE * 4) {
    throw new UsageError(`${name} is not a file of a reasonable size.`);
  }
  return readFile(file, "utf8").catch(() => {
    throw new UsageError(`Cannot read ${name}.`);
  });
}

/** The items of a comma-separated list, trimmed, without empty ones. */
export function commaList(text: string): string[] {
  return text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
}

export function positiveInt(text: string | boolean, flag: string): number {
  const n = typeof text === "string" && /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new UsageError(`${flag} must be a positive whole number.`);
  return n;
}

/** What a command may set on the engine it runs: who is running Silica. */
export interface EngineSettings {
  shell?: Shell;
  confirm?: Confirmer;
  /** Never write to a store. */
  readOnly?: boolean;
  researcher?: Researcher;
}

/** Runs `work` with the engine of the deployment found for this command. */
export async function withEngine<T>(
  values: Values,
  io: Io,
  work: (engine: Engine, found: FoundDeployment) => Promise<T>,
  engineOptions: EngineSettings = {},
): Promise<T> {
  const found = await findDeployment({
    ...(typeof values.config === "string" ? { config: values.config } : {}),
    env: io.env,
    cwd: io.cwd,
  });
  return runEngine(found, io, (engine) => work(engine, found), engineOptions);
}

/**
 * Whether a directory may point at a local path or a non-https remote
 * (`SILICA_ALLOW_LOCAL_REMOTES=1`). Off by default: a directory is shared content, and its
 * entries must not make this machine clone a repository of its own. For tests and for a
 * directory you keep on your own disk.
 */
export function allowLocalRemotes(io: Io): boolean {
  return io.env.SILICA_ALLOW_LOCAL_REMOTES === "1";
}

/** Starts an engine over a deployment, runs `work`, and always stops the engine. */
export async function runEngine<T>(
  deployment: LoadedConfig & { defaults?: ScopeDefaults },
  io: Io,
  work: (engine: Engine) => Promise<T>,
  engineOptions: EngineSettings = {},
): Promise<T> {
  const engine = await Engine.start({
    ...deployment,
    allowLocalRemotes: allowLocalRemotes(io),
    ...engineOptions,
  });
  try {
    return await work(engine);
  } finally {
    await engine.settled();
    engine.close();
  }
}

export function storeOf(values: Values): string | undefined {
  return typeof values.store === "string" ? values.store : undefined;
}
