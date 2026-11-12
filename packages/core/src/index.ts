/** Name of this package, as published. */
export const PACKAGE_NAME = "@silica/core";

export type * from "./config.ts";
export * from "./fact-key.ts";
export { sha256, sha256Hex, utf8Encode } from "./hash.ts";
export * from "./model.ts";
export { contentHash, normalise } from "./normalise.ts";
export type * from "./ports.ts";
export * from "./privacy.ts";
export {
  DEFAULT_DEADLINE_MS,
  DEFAULT_MAX_AGE,
  validateDeploymentConfig,
  validateStoreConfig,
} from "./validate/config.ts";
export {
  type Issue,
  isDate,
  isDatetime,
  parseDuration,
  type Validation,
} from "./validate/kit.ts";
export {
  FACT_MODES,
  isLevel,
  isProblem,
  LEVELS,
  MAX_REGEX_PATTERN,
  PROBLEMS,
  validateExtract,
  validateFactSpec,
  validateLocus,
  validateSourceRecipe,
  validateVerdict,
  validateXSilica,
  XSILICA_VERSION,
} from "./validate/model.ts";
