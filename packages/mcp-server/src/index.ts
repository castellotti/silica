/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/mcp-server";

export {
  DEFAULT_MAX_BODY,
  DEFAULT_MAX_CONCURRENT,
  HttpConfigError,
  type HttpOptions,
  type HttpService,
  isLoopback,
  MIN_TOKEN_LENGTH,
  startSilicaHttp,
  type Token,
  tokenMatcher,
} from "./http.ts";
export { DEFAULT_MAX_OUTPUT, MIN_MAX_OUTPUT } from "./limit.ts";
export { jsonLogger, type Logger, type LogRecord } from "./log.ts";
export {
  ExtractSchema,
  LookupInput,
  LookupOutput,
  SourceSchema,
  StatusInput,
  StatusOutput,
  SubmitInput,
  SubmitOutput,
  VerifyInput,
  VerifyOutput,
} from "./schemas.ts";
export { createSilicaServer, DEADLINE_GRACE_MS, type SilicaServerOptions } from "./server.ts";
export { type StdioOptions, serveSilicaStdio } from "./stdio.ts";
