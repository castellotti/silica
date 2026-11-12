/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/store-okf";

export {
  type Bundle,
  type BundleLimits,
  DEFAULT_LIMITS,
  loadBundle,
  STORE_CONFIG_FILE,
} from "./bundle.ts";
export { BODY_FACT_ID, type Concept, parseConcept } from "./concept.ts";
export type { IssueRule, Severity, StoreIssue } from "./issues.ts";
export { type ResolvedLocus, resolveLocus } from "./locus.ts";
export { MAX_QUERY_TERMS, MAX_SEARCH_LIMIT, SearchIndex, stem, terms } from "./search.ts";
export { OkfStore, type OkfStoreOptions, type StoreCheck } from "./store.ts";
