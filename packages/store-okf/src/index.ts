/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/store-okf";

export { bodyEdits } from "./body.ts";
export {
  type Bundle,
  type BundleLimits,
  compare,
  conceptPlaceProblem,
  DEFAULT_LIMITS,
  type DirectoryListing,
  decode,
  defaultConfig,
  isBundlePath,
  isExcluded,
  loadBundle,
  readBytes,
  readConfig,
  readSnapshot,
  type Snapshot,
  type SnapshotFile,
  STORE_CONFIG_FILE,
} from "./bundle.ts";
export {
  BODY_FACT_ID,
  buildFact,
  type Concept,
  checkFact,
  KNOWLEDGE_STORE_TYPE,
  nonEmptyString,
  parseConcept,
  reportDuplicateHeadings,
  stringList,
} from "./concept.ts";
export { applySplices, lineStarts, newlineOf, type Splice } from "./edit.ts";
export { FrontmatterEditor, renderYaml } from "./frontmatter.ts";
export { blobId, gitHead, gitTree } from "./git.ts";
export { IssueList, type IssueRule, type Severity, type StoreIssue } from "./issues.ts";
export { type ResolvedLocus, resolveLocus } from "./locus.ts";
export { RESERVED_FILES } from "./reserved.ts";
export { MAX_SEARCH_LIMIT, SearchIndex } from "./search.ts";
export {
  type BundleStore,
  type OkfSnapshot,
  OkfStore,
  type OkfStoreOptions,
  type StoreCheck,
} from "./store.ts";
export {
  applyChangeToConcept,
  ChangeError,
  factKeysReadBack,
  fieldValue,
  unsetProblem,
} from "./write.ts";
export { parseYaml, type YamlResult } from "./yaml.ts";
