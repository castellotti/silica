/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/mcp-server";

export { DEFAULT_MAX_OUTPUT, MIN_MAX_OUTPUT } from "./limit.ts";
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
export { createSilicaServer, type SilicaServerOptions } from "./server.ts";
export { type StdioOptions, serveSilicaStdio } from "./stdio.ts";
