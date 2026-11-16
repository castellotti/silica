// Serving over stdio: the MCP stream owns stdout, so nothing else may be written there.

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Engine } from "@silica/runtime";
import { createSilicaServer, type SilicaServerOptions } from "./server.ts";

export interface StdioOptions extends SilicaServerOptions {
  /** Called with an error the transport cannot report in-band (write it to stderr). */
  onError?: (error: Error) => void;
}

/**
 * Serves the engine's tools to the client on stdin/stdout until the client closes its end or
 * `signal` aborts. Resolves when the connection has ended.
 */
export async function serveSilicaStdio(
  engine: Engine,
  options: StdioOptions & { signal?: AbortSignal } = {},
): Promise<void> {
  // The factory runs once per connection, after the policies are known.
  const server = await createSilicaServer(engine, options);
  await new Promise<void>((resolve) => {
    const handle = serveStdio(() => server, {
      ...(options.onError ? { onerror: options.onError } : {}),
    });
    const done = () => {
      void handle.close().finally(resolve);
    };
    server.server.onclose = resolve;
    options.signal?.addEventListener("abort", done, { once: true });
    if (options.signal?.aborted) done();
  });
}
