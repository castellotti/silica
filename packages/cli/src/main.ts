// The `silica` command. `main` takes its arguments and surroundings as parameters and returns the
// exit code, so tests can run it in-process; `bin.ts` connects it to the real process.

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { GapStatus } from "@silica/core";
import { Engine, findDeployment } from "@silica/runtime";
import { OkfStore } from "@silica/store-okf";
import {
  renderCheck,
  renderGaps,
  renderStatus,
  renderVerify,
  type StatusReport,
  type StoreReport,
} from "./format.ts";
import { initStore } from "./init.ts";

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Exit codes. */
export const EXIT = {
  ok: 0,
  /** A check found a problem (`verify`, `check-store`). */
  failed: 1,
  /** The command could not run (usage, configuration, unreadable store). */
  error: 2,
} as const;

/** Set by the bundle; undefined when run from source. */
declare const SILICA_VERSION: string | undefined;

const USAGE = `Usage: silica <command> [options]

Commands:
  init <dir> [--title <text>]     Create a minimal store in <dir>.
  check-store [<dir>]             Check a store against the OKF and Silica rules.
  lookup <query> [--limit <n>]    Search the store and check each fact found. Put -- before a
                                  query word that starts with -.
  verify <fact-key>... | --all    Check facts against their sources now. Exit code 1 if any
         [--deadline <ms>]        fact is not verified or validly attested.
  gaps list [--status <status>]   List recorded knowledge gaps.
  status                          Show the stores, the state directory and the counters.

Options:
  --config <file>   Deployment file. Without it: SILICA_CONFIG, ./silica.config.yaml, the
                    SILICA_STORE_* variables, or the store around the working directory.
  --store <id>      Store to use (default: the first one configured).
  --json            Print a JSON report.
  -h, --help        Show this help.
  --version         Show the version.

Exit codes: 0 success; 1 a check found a problem; 2 the command could not run.
`;

/** A mistake in the command line. */
class UsageError extends Error {}

type Values = Record<string, string | boolean | undefined>;

const COMMON = {
  config: { type: "string" },
  store: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Spec = Record<string, { type: "string" | "boolean"; short?: string }>;

function parse(args: readonly string[], extra: Spec = {}) {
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

const GAP_STATUSES: readonly GapStatus[] = ["open", "in-progress", "resolved", "abandoned"];

/** Runs one command; returns the exit code. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
        io.stderr(USAGE);
        return EXIT.error;
      case "help":
      case "-h":
      case "--help":
        io.stdout(USAGE);
        return EXIT.ok;
      case "--version":
        io.stdout(`${typeof SILICA_VERSION === "string" ? SILICA_VERSION : "development"}\n`);
        return EXIT.ok;
      case "init":
        return await init(rest, io);
      case "check-store":
        return await checkStore(rest, io);
      case "lookup":
        return await lookupCommand(rest, io);
      case "verify":
        return await verify(rest, io);
      case "gaps":
        return await gaps(rest, io);
      case "status":
        return await status(rest, io);
      default:
        throw new UsageError(`Unknown command: ${command}.`);
    }
  } catch (e) {
    const hint = e instanceof UsageError ? "Run 'silica --help' for usage.\n" : "";
    io.stderr(`silica: ${e instanceof Error ? e.message : String(e)}\n${hint}`);
    return EXIT.error;
  }
}

/** Prints the help and returns true if `--help` was given. */
function helped(values: Values, io: Io): boolean {
  if (values.help) io.stdout(USAGE);
  return values.help === true;
}

function print(io: Io, values: Values, report: unknown, text: () => string): void {
  io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : text());
}

/** Runs `work` with the engine of the deployment found for this command. */
async function withEngine<T>(
  values: Values,
  io: Io,
  work: (engine: Engine, source: string) => Promise<T>,
): Promise<T> {
  const found = await findDeployment({
    ...(typeof values.config === "string" ? { config: values.config } : {}),
    env: io.env,
    cwd: io.cwd,
  });
  const engine = await Engine.start(found);
  try {
    return await work(engine, found.source);
  } finally {
    await engine.settled();
    engine.close();
  }
}

function storeOf(values: Values): string | undefined {
  return typeof values.store === "string" ? values.store : undefined;
}

async function init(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { title: { type: "string" } });
  if (helped(values, io)) return EXIT.ok;
  if (values.config !== undefined || values.store !== undefined) {
    throw new UsageError("init does not use --config or --store.");
  }
  if (positionals.length !== 1) throw new UsageError("init needs exactly one directory.");
  const dir = resolve(io.cwd, positionals[0] as string);
  const title = typeof values.title === "string" ? values.title : undefined;
  const result = await initStore(dir, title);
  print(io, values, { dir, ...result }, () => {
    const kept = result.kept.length > 0 ? ` Kept the existing ${result.kept.join(", ")}.` : "";
    return (
      `Created a Silica store in ${dir}: ${result.created.join(", ")}.${kept}\n` +
      `Add concepts as markdown files, list their sources under sources.allow in ` +
      `.silica/config.yaml, then run 'silica check-store ${positionals[0]}'.\n`
    );
  });
  return EXIT.ok;
}

async function checkStore(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 1) throw new UsageError("check-store takes at most one directory.");
  let check: Awaited<ReturnType<Engine["check"]>>;
  if (positionals[0] !== undefined) {
    if (values.store !== undefined) throw new UsageError("Give a directory or --store, not both.");
    if (values.config !== undefined)
      throw new UsageError("Give a directory or --config, not both.");
    const root = resolve(io.cwd, positionals[0]);
    if (!(await isDirectory(root))) throw new Error(`${root} is not a directory.`);
    const store = new OkfStore({ id: "main", root });
    check = { store: root, ...(await store.check()) };
  } else {
    check = await withEngine(values, io, (engine) => engine.check(storeOf(values)));
  }
  print(io, values, check, () => renderCheck(check));
  return check.errors.length > 0 ? EXIT.failed : EXIT.ok;
}

async function lookupCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { limit: { type: "string" } });
  if (helped(values, io)) return EXIT.ok;
  const query = positionals.join(" ");
  if (query.trim() === "") throw new UsageError("lookup needs a query.");
  const limit = values.limit === undefined ? undefined : positiveInt(values.limit, "--limit");
  const store = storeOf(values);
  const result = await withEngine(values, io, (engine) =>
    engine.lookup({
      query,
      ...(store !== undefined ? { store } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  );
  print(io, values, result, () => result.summary);
  return EXIT.ok;
}

async function verify(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    all: { type: "boolean" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  if (values.all === true && positionals.length > 0) {
    throw new UsageError("Give fact keys or --all, not both.");
  }
  if (values.all !== true && positionals.length === 0) {
    throw new UsageError("verify needs fact keys or --all.");
  }
  const deadlineMs =
    values.deadline === undefined ? undefined : positiveInt(values.deadline, "--deadline");
  const store = storeOf(values);
  const report = await withEngine(values, io, (engine) =>
    engine.verify({
      facts: values.all === true ? "all" : positionals,
      ...(store !== undefined ? { store } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    }),
  );
  print(io, values, report, () => renderVerify(report));
  return report.ok ? EXIT.ok : EXIT.failed;
}

async function gaps(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { status: { type: "string" } });
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length !== 1 || positionals[0] !== "list") {
    throw new UsageError("Usage: silica gaps list [--store <id>] [--status <status>].");
  }
  const status = values.status;
  if (status !== undefined && !GAP_STATUSES.includes(status as GapStatus)) {
    throw new UsageError(`--status must be one of: ${GAP_STATUSES.join(", ")}.`);
  }
  const store = storeOf(values);
  const list = await withEngine(values, io, (engine) =>
    engine.state.listGaps({
      ...(store !== undefined ? { store } : {}),
      ...(status !== undefined ? { status: status as GapStatus } : {}),
    }),
  );
  print(io, values, list, () => renderGaps(list));
  return EXIT.ok;
}

async function status(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args);
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("status takes no arguments.");
  const only = storeOf(values);
  const report = await withEngine(values, io, async (engine, source): Promise<StatusReport> => {
    const shown = engine.stores().filter((s) => only === undefined || s.id === only);
    if (shown.length === 0) throw new Error(`Unknown store: ${only}.`);
    const stores = await Promise.all(
      shown.map(async (s): Promise<StoreReport> => {
        try {
          const check = await engine.check(s.id);
          return {
            ...s,
            revision: check.revision,
            errors: check.errors.length,
            warnings: check.warnings.length,
          };
        } catch (e) {
          return { ...s, readError: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
    const [counters, gapList] = await Promise.all([
      engine.state.counters(),
      engine.state.listGaps(),
    ]);
    const days = Object.values(counters.days);
    return {
      config: source,
      stateDir: engine.config.state ?? "",
      stores,
      lookups: {
        total: sum(days.map((d) => d.lookups)),
        notCovered: sum(days.map((d) => d.notCovered)),
        researchNeeded: sum(days.map((d) => d.researchNeeded)),
        days: days.length,
      },
      gaps: { open: gapList.filter((g) => g.status === "open").length, total: gapList.length },
      stateProblems: engine.state.problems(),
    };
  });
  print(io, values, report, () => renderStatus(report));
  return EXIT.ok;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function positiveInt(text: string | boolean, flag: string): number {
  const n = typeof text === "string" && /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new UsageError(`${flag} must be a positive whole number.`);
  return n;
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
