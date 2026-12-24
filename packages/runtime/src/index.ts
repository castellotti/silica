/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/runtime";

export type { ClaimOutcome, ClaimRequest, ClaimResult } from "./claim.ts";
export {
  ConfigError,
  DEPLOYMENT_FILE,
  deploymentFromEnv,
  deploymentFromRegistry,
  type FindOptions,
  type FoundDeployment,
  findDeployment,
  type LoadedConfig,
  loadDeploymentConfig,
  NoDeploymentError,
  type ScopeDefaults,
  STORE_CONFIG,
} from "./config.ts";
export {
  type CheckedFact,
  type Clash,
  DIRECTORY_REFRESH_MS,
  type DirectoryStatus,
  Engine,
  type EngineOptions,
  type FetcherSettings,
  isHttpsRemote,
  type ListedStore,
  refreshDelay,
  type StoreState,
  type StoreStatus,
  type UncheckedFact,
  type UncheckedReason,
  VERIFY_RETRY_DELAY_MS,
  type VerifyReport,
  type VerifyRequest,
} from "./engine.ts";
export type {
  GenerateAction,
  GeneratedConcept,
  GeneratedFact,
  GenerateProblem,
  GenerateReport,
  GenerateRequest,
} from "./generate.ts";
export type {
  PinAction,
  PinFailure,
  PinnedFact,
  PinReport,
  PinRequest,
} from "./pin.ts";
export {
  allowRuleFor,
  type PromoteOutcome,
  type PromoteReason,
  type PromoteRequest,
  type PromoteResult,
} from "./promote.ts";
export {
  PROJECT_FILE,
  REGISTRY_FILE,
  RegistryError,
  readProjectFile,
  readRegistry,
  registryExists,
  registryPath,
  renderRegistry,
  withActive,
  withDirectory,
  withoutDirectory,
  withoutStore,
  withStore,
  writeRegistry,
} from "./registry.ts";
export {
  DEFAULT_RESEARCH_LIMIT,
  type GapResult,
  MAX_GAP_ATTEMPTS,
  MAX_RESEARCH_LIMIT,
  RESEARCH_GAP_DEADLINE_MS,
  type ResearchReport,
} from "./research.ts";
export { ChatError, type ChatOptions, chatResearcher } from "./research-chat.ts";
export {
  buildPrompt,
  childEnvironment,
  claudeArguments,
  credentialNames,
  HarnessError,
  type HarnessOptions,
  harnessResearcher,
} from "./research-harness.ts";
export { detectFormat, FormatStore, type StoreFormat } from "./store-format.ts";
export type { SubmitOutcome, SubmitReason, SubmitRequest, SubmitResult } from "./submit.ts";
export {
  type ProposeOutcome,
  type ProposeReason,
  type ProposeRequest,
  type ProposeResult,
  proposeUpstream,
  type UpstreamContext,
  upstreamWriter,
} from "./upstream.ts";
