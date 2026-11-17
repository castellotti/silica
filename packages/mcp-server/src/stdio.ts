// Serving over stdio: the MCP stream owns stdout, so nothing else may be written there.

import type { Engine } from "@castellotti/runtime";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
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
  await createSilicaServer(engine, options); // fail early on a bad option or store
  await new Promise<void>((resolve) => {
    // The connection ends when the transport closes, whatever instance the SDK has pinned.
    const transport = new StdioServerTransport();
    let inner = transport.onclose;
    Object.defineProperty(transport, "onclose", {
      get: () => () => {
        inner?.();
        resolve();
      },
      set: (fn: (() => void) | undefined) => {
        inner = fn;
      },
      configurable: true,
    });
    // The SDK may build and discard an instance while it opens, so each call builds its own.
    const handle = serveStdio(() => createSilicaServer(engine, options), {
      transport,
      ...(options.onError ? { onerror: options.onError } : {}),
    });
    const done = () => {
      handle.close().then(resolve, (e: unknown) => {
        options.onError?.(e instanceof Error ? e : new Error(String(e)));
        resolve();
      });
    };
    options.signal?.addEventListener("abort", done, { once: true });
    if (options.signal?.aborted) done();
  });
}
