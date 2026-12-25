// The `mcp` command: the tools over the Model Context Protocol. On stdio the protocol owns stdout,
// so this command never prints there; anything it has to say goes to stderr.

import { CONTRIBUTOR_LABEL } from "@castellotti/core";
import {
  EXIT,
  helped,
  type Io,
  parse,
  positiveInt,
  UsageError,
  type Values,
  withEngine,
} from "./common.ts";

/** Runs `work` until SIGINT or SIGTERM aborts the signal it is given. */
async function untilSignal<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await work(stop.signal);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function outputLimit(values: Values, io: Io): number | undefined {
  const fromEnv = io.env.SILICA_MCP_MAX_OUTPUT;
  if (typeof values["max-output"] === "string") {
    return positiveInt(values["max-output"], "--max-output");
  }
  return fromEnv !== undefined && fromEnv !== ""
    ? positiveInt(fromEnv, "SILICA_MCP_MAX_OUTPUT")
    : undefined;
}

/**
 * The person at this machine, from --as or SILICA_AS (empty: none). Only for --stdio: over HTTP a
 * caller's label comes from its token.
 */
function personOf(values: Values, io: Io): string | undefined {
  if (values.http === true) {
    if (values.as !== undefined) {
      throw new UsageError("--as is for --stdio: over HTTP a caller's label comes from its token.");
    }
    return undefined;
  }
  const given = typeof values.as === "string" ? values.as : io.env.SILICA_AS;
  if (given === undefined || given === "") return undefined;
  if (!CONTRIBUTOR_LABEL.test(given)) {
    throw new UsageError(
      `${values.as !== undefined ? "--as" : "SILICA_AS"} must be a plain label: letters, digits, '.', '_' or '-', at most 64 characters.`,
    );
  }
  return given;
}

export async function mcpCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    stdio: { type: "boolean" },
    http: { type: "boolean" },
    "max-output": { type: "string" },
    shell: { type: "string" },
    bind: { type: "string" },
    port: { type: "string" },
    deadline: { type: "string" },
    "max-body": { type: "string" },
    "max-concurrent": { type: "string" },
    "allow-origins": { type: "string" },
    as: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("mcp takes no arguments.");
  if ((values.stdio === true) === (values.http === true)) {
    throw new UsageError("silica mcp needs exactly one of --stdio and --http.");
  }
  const limit = outputLimit(values, io);
  // The MCP SDK is only loaded when this command runs.
  const mcp = await import("@castellotti/mcp-server");
  if (limit !== undefined && limit < mcp.MIN_MAX_OUTPUT) {
    throw new UsageError(`The output limit must be at least ${mcp.MIN_MAX_OUTPUT} characters.`);
  }
  const maxOutput = limit !== undefined ? { maxOutput: limit } : {};
  const onError = (e: Error) => io.stderr(`silica mcp: ${e.message}\n`);

  const number = (flag: string) =>
    typeof values[flag] === "string" ? positiveInt(values[flag], `--${flag}`) : undefined;
  const deadline = number("deadline");

  const shell = values.shell;
  if (shell !== undefined && shell !== "cli" && shell !== "claude-code") {
    throw new UsageError("--shell must be cli or claude-code.");
  }
  if (shell !== undefined && values.http === true) throw new UsageError("--shell is for --stdio.");
  const person = personOf(values, io);

  if (values.stdio === true) {
    for (const flag of ["bind", "port", "max-body", "max-concurrent", "allow-origins"] as const) {
      if (values[flag] !== undefined) throw new UsageError(`--${flag} is for --http.`);
    }
    await untilSignal((signal) =>
      withEngine(
        values,
        io,
        (engine) =>
          mcp.serveSilicaStdio(engine, {
            signal,
            ...maxOutput,
            ...(deadline !== undefined ? { deadlineMs: deadline } : {}),
            // One person is at the other end of stdio: the one who set the label. It is credited
            // for what they submit, not for repairs a lookup proposes.
            ...(person !== undefined ? { person } : {}),
            onError,
          }),
        // The client shows the user each call that may write and runs it only once they approve it,
        // so a call that reaches the engine has been confirmed already.
        shell === "claude-code" ? { shell, confirm: async () => true } : {},
      ),
    );
    return EXIT.ok;
  }

  const [port, maxBody, maxConcurrent] = [
    number("port"),
    number("max-body"),
    number("max-concurrent"),
  ];
  if (port !== undefined && port > 65535) throw new UsageError("--port must be at most 65535.");
  await untilSignal((signal) =>
    // A service writes as a bot and never asks: nobody is there to confirm a change.
    withEngine(
      values,
      io,
      async (engine) => {
        const { server } = engine.config;
        const tokens = server.tokens.map((t) => {
          const token = io.env[t.env];
          if (token === undefined || token === "") {
            throw new UsageError(
              `The token for "${t.label}" is read from ${t.env}, which is not set.`,
            );
          }
          return { label: t.label, token };
        });
        const service = await mcp.startSilicaHttp(engine, {
          bind: typeof values.bind === "string" ? values.bind : server.bind,
          port: port ?? server.port,
          tokens,
          ...(server.oauth !== undefined ? { oauth: server.oauth } : {}),
          ...maxOutput,
          deadlineMs: deadline ?? engine.config.deadlineMs,
          ...(maxBody !== undefined ? { maxBodyBytes: maxBody } : {}),
          ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
          ...(typeof values["allow-origins"] === "string"
            ? { allowedOrigins: values["allow-origins"].split(",").filter((h) => h !== "") }
            : {}),
          log: mcp.jsonLogger((line) => io.stderr(`${line}\n`)),
        });
        io.stderr(
          `silica mcp: serving ${service.url}` +
            `${tokens.length === 0 && server.oauth === undefined ? " (no token: loopback only)" : ""}\n`,
        );
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await service.close();
      },
      { shell: "server" },
    ),
  );
  return EXIT.ok;
}
