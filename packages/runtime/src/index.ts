/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/runtime";

export {
  ConfigError,
  deploymentFromEnv,
  type LoadedConfig,
  loadDeploymentConfig,
} from "./config.ts";
export {
  Engine,
  type EngineOptions,
  type FetcherSettings,
  refreshDelay,
  type StoreStatus,
} from "./engine.ts";
