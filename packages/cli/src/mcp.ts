// The `mcp` command: the tools over the Model Context Protocol. On stdio the protocol owns stdout,
// so this command never prints there; anything it has to say goes to stderr.

import { EXIT, helped, type Io, parse, positiveInt, UsageError, withEngine } from "./common.ts";

export async function mcpCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    stdio: { type: "boolean" },
    "max-output": { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  if (positionals.length > 0) throw new UsageError("mcp takes no arguments.");
  if (values.stdio !== true) {
    throw new UsageError("silica mcp needs --stdio (the only transport so far).");
  }
  const fromEnv = io.env.SILICA_MCP_MAX_OUTPUT;
  const limit =
    typeof values["max-output"] === "string"
      ? positiveInt(values["max-output"], "--max-output")
      : fromEnv !== undefined && fromEnv !== ""
        ? positiveInt(fromEnv, "SILICA_MCP_MAX_OUTPUT")
        : undefined;
  // The MCP SDK is only loaded when this command runs.
  const { serveSilicaStdio, MIN_MAX_OUTPUT } = await import("@silica/mcp-server");
  if (limit !== undefined && limit < MIN_MAX_OUTPUT) {
    throw new UsageError(`The output limit must be at least ${MIN_MAX_OUTPUT} characters.`);
  }
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await withEngine(values, io, (engine) =>
      serveSilicaStdio(engine, {
        signal: stop.signal,
        ...(limit !== undefined ? { maxOutput: limit } : {}),
        onError: (e) => io.stderr(`silica mcp: ${e.message}\n`),
      }),
    );
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return EXIT.ok;
}
