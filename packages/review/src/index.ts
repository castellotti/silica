/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/review";

export { type ChangedFact, type Diff, diffStores, type OutsideChange, type Side } from "./diff.ts";
export {
  type ForgeClient,
  ghForge,
  LABELS,
  type PullRequest,
  restForge,
  STATUS_CONTEXT,
} from "./forge.ts";
export {
  type GitlabRestOptions,
  type GlabOptions,
  gitlabRestForge,
  glabForge,
} from "./gitlab-forge.ts";
export { ownRepoMatcher, repoId } from "./own.ts";
export {
  buildReport,
  classify,
  FACT_RESULTS,
  type FactCheck,
  type FactResult,
  type PrReport,
  renderJson,
  renderMarkdown,
} from "./report.ts";
export {
  BRANCH_PREFIX,
  type ReviewOptions,
  type ReviewResult,
  reviewPr,
  type WatchOptions,
  watch,
} from "./runners.ts";
export { type VerifyPrOptions, verifyPr } from "./verify-pr.ts";
