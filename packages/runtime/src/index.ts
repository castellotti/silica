/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/runtime";

export {
  ConfigError,
  DEPLOYMENT_FILE,
  deploymentFromEnv,
  type FindOptions,
  type FoundDeployment,
  findDeployment,
  type LoadedConfig,
  loadDeploymentConfig,
  NoDeploymentError,
  STORE_CONFIG,
} from "./config.ts";
export {
  type CheckedFact,
  Engine,
  type EngineOptions,
  type FetcherSettings,
  refreshDelay,
  type StoreStatus,
  type VerifyReport,
  type VerifyRequest,
} from "./engine.ts";
