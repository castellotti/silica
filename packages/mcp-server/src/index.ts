/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/mcp-server";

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
export { DEFAULT_MAX_OUTPUT, fit, MIN_MAX_OUTPUT } from "./limit.ts";
export { jsonLogger, type Logger, type LogRecord } from "./log.ts";
export {
  createOAuthVerifier,
  labelFrom,
  type OAuthConfig,
  type OAuthOptions,
  type OAuthResult,
  type OAuthVerifier,
} from "./oauth.ts";
export { oneLine } from "./redact.ts";
export {
  ExtractSchema,
  LookupInput,
  LookupOutput,
  PromoteInput,
  PromoteOutput,
  ProposeInput,
  ProposeOutput,
  SourceSchema,
  StatusInput,
  StatusOutput,
  SubmitInput,
  SubmitOutput,
  VerifyInput,
  VerifyOutput,
} from "./schemas.ts";
export {
  createSilicaServer,
  DEADLINE_GRACE_MS,
  fitLookup,
  lookupOutput,
  lookupSearch,
  proposeTarget,
  SERVER_VERSION,
  type SilicaServerOptions,
  verifyKeys,
} from "./server.ts";
export { statusReport } from "./status.ts";
export { type StdioOptions, serveSilicaStdio } from "./stdio.ts";
export { INSTRUCTIONS, TOOL_TEXT, type ToolText } from "./tools.ts";
