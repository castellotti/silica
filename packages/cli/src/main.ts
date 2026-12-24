// The `silica` command. `main` takes its arguments and surroundings as parameters and returns the
// exit code, so tests can run it in-process; `bin.ts` connects it to the real process.

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { type GapStatus, MAX_LOOKUP_QUERIES, validateGenerateConfig } from "@castellotti/core";
import { type Engine, FormatStore } from "@castellotti/runtime";
import { parseYaml } from "@castellotti/store-okf";
import {
  EXIT,
  helped,
  type Io,
  parse,
  positiveInt,
  print,
  repeated,
  storeOf,
  USAGE,
  UsageError,
  withEngine,
} from "./common.ts";
import {
  renderCheck,
  renderGaps,
  renderGenerate,
  renderPin,
  renderStatus,
  renderVerify,
  type StatusReport,
  type StoreReport,
} from "./format.ts";
import { hookCommand } from "./hook.ts";
import { initStore } from "./init.ts";
import { mcpCommand } from "./mcp.ts";
import { promoteCommand } from "./promote.ts";
import { proposeCommand } from "./propose.ts";
import { researchCommand } from "./research.ts";
import { reviewCommand, verifyPrCommand } from "./review.ts";
import { directoryCommand, storeCommand } from "./stores.ts";
import { submitCommand } from "./submit.ts";
import { teachCommand } from "./teach.ts";

export { EXIT, type Io };

/** Set by the bundle; undefined when run from source. */
declare const SILICA_VERSION: string | undefined;

const GAP_STATUSES: readonly GapStatus[] = [
  "open",
  "in-progress",
  "resolved",
  "abandoned",
  "needs-allowlist",
];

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
      case "pin":
        return await pin(rest, io);
      case "generate":
        return await generate(rest, io);
      case "submit":
        return await submitCommand(rest, io);
      case "teach":
        return await teachCommand(rest, io);
      case "propose":
        return await proposeCommand(rest, io);
      case "promote":
        return await promoteCommand(rest, io);
      case "hook":
        return await hookCommand(rest, io);
      case "mcp":
        return await mcpCommand(rest, io);
      case "research":
        return await researchCommand(rest, io);
      case "review":
        return await reviewCommand(rest, io);
      case "verify-pr":
        return await verifyPrCommand(rest, io);
      case "gaps":
        return await gaps(rest, io);
      case "status":
        return await status(rest, io);
      case "store":
        return await storeCommand(rest, io);
      case "directory":
        return await directoryCommand(rest, io);
      default:
        throw new UsageError(`Unknown command: ${command}.`);
    }
  } catch (e) {
    const hint = e instanceof UsageError ? "Run 'silica --help' for usage.\n" : "";
    io.stderr(`silica: ${e instanceof Error ? e.message : String(e)}\n${hint}`);
    return EXIT.error;
  }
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
    const store = new FormatStore({ id: "main", root });
    check = { store: root, ...(await store.check()) };
  } else {
    check = await withEngine(values, io, (engine) => engine.check(storeOf(values)));
  }
  print(io, values, check, () => renderCheck(check));
  return check.errors.length > 0 ? EXIT.failed : EXIT.ok;
}

async function lookupCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    limit: { type: "string" },
    within: { type: "string", multiple: true },
    also: { type: "string", multiple: true },
  });
  if (helped(values, io)) return EXIT.ok;
  const query = positionals.join(" ");
  if (query.trim() === "") throw new UsageError("lookup needs a query.");
  const limit = values.limit === undefined ? undefined : positiveInt(values.limit, "--limit");
  const within = repeated(values, "within");
  // The words are one search, as always; each --also adds another, answered in the same call.
  const also = repeated(values, "also");
  if (also?.some((q) => q.trim() === "")) throw new UsageError("--also needs a query.");
  if (also !== undefined && also.length + 1 > MAX_LOOKUP_QUERIES) {
    throw new UsageError(`lookup takes at most ${MAX_LOOKUP_QUERIES} searches in all.`);
  }
  const store = storeOf(values);
  const result = await withEngine(values, io, (engine) =>
    engine.lookupAny({
      ...(also === undefined ? { query } : { queries: [query, ...also] }),
      ...(store !== undefined ? { store } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(within !== undefined ? { within } : {}),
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

async function pin(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    all: { type: "boolean" },
    derived: { type: "boolean" },
    write: { type: "boolean" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  if (values.all === true && positionals.length > 0) {
    throw new UsageError("Give fact keys or --all, not both.");
  }
  if (values.all !== true && positionals.length === 0) {
    throw new UsageError("pin needs fact keys or --all.");
  }
  const deadlineMs =
    values.deadline === undefined ? undefined : positiveInt(values.deadline, "--deadline");
  const store = storeOf(values);
  const report = await withEngine(values, io, (engine) =>
    engine.pin({
      facts: values.all === true ? "all" : positionals,
      ...(store !== undefined ? { store } : {}),
      ...(values.derived === true ? { derived: true } : {}),
      ...(values.write === true ? { write: true } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    }),
  );
  print(io, values, report, () => renderPin(report));
  return report.ok ? EXIT.ok : EXIT.failed;
}

async function generate(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    write: { type: "boolean" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const file = positionals[0];
  if (file === undefined || positionals.length > 1) {
    throw new UsageError("Usage: silica generate <generate.yaml> [--write] [--store <id>].");
  }
  const deadlineMs =
    values.deadline === undefined ? undefined : positiveInt(values.deadline, "--deadline");
  let text: string;
  try {
    text = await readFile(resolve(file), "utf8");
  } catch {
    throw new UsageError(`Cannot read ${file}.`);
  }
  const yaml = parseYaml(text);
  if (!yaml.ok) throw new UsageError(`${file} is not valid YAML: ${yaml.message}`);
  const checked = validateGenerateConfig(yaml.value);
  if (!checked.ok) {
    const problems = checked.errors.map(
      (e) => `  ${e.path === "" ? "(file)" : e.path}: ${e.message}`,
    );
    throw new UsageError(`${file} is not a valid generate file:\n${problems.join("\n")}`);
  }
  const store = storeOf(values);
  const report = await withEngine(values, io, (engine) =>
    engine.generate({
      config: checked.value,
      ...(store !== undefined ? { store } : {}),
      ...(values.write === true ? { write: true } : {}),
      ...(typeof SILICA_VERSION === "string" ? { generator: `silica/${SILICA_VERSION}` } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    }),
  );
  print(io, values, report, () => renderGenerate(report));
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
  const report = await withEngine(values, io, async (engine, found): Promise<StatusReport> => {
    const shown = engine.stores().filter((s) => only === undefined || s.id === only);
    if (shown.length === 0) throw new Error(`Unknown store: ${only}.`);
    const stores = await Promise.all(
      shown.map(async (s): Promise<StoreReport> => {
        if (s.state === "unreachable") return s;
        try {
          const [check, attestations] = await Promise.all([
            engine.check(s.id),
            engine.attestations(s.id),
          ]);
          return {
            ...s,
            revision: check.revision,
            errors: check.errors.length,
            warnings: check.warnings.length,
            ...(attestations.attested > 0 ? { attestations } : {}),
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
      config: found.source,
      stateDir: engine.config.state ?? "",
      stores,
      directories: engine.directories(),
      listed: engine.listed(),
      clashes: engine.clashes(),
      lookups: {
        total: sum(days.map((d) => d.lookups)),
        notCovered: sum(days.map((d) => d.notCovered)),
        researchNeeded: sum(days.map((d) => d.researchNeeded)),
        days: days.length,
      },
      gaps: { open: gapList.filter((g) => g.status === "open").length, total: gapList.length },
      ...(engine.upstreamRepos > 0
        ? { upstream: (engine.config.upstream?.repos ?? []).map((r) => r.repo) }
        : {}),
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

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
