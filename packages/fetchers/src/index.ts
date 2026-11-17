/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/fetchers";

export {
  type AddressOptions,
  type AddressPolicy,
  isPublicAddress,
  type ResolvedAddress,
  type Resolver,
  systemResolver,
} from "./address.ts";
export { type AllowOptions, DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS } from "./common.ts";
export { FileFetcher, type FileFetcherOptions } from "./file.ts";
export { type GitCredential, GitFetcher, type GitFetcherOptions } from "./git.ts";
export { htmlToText } from "./html.ts";
export { HttpFetcher, type HttpFetcherOptions, isTextType } from "./http.ts";
