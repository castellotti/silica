/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/core";

export * from "./allow.ts";
export * from "./config.ts";
export * from "./extract.ts";
export * from "./fact-key.ts";
export * from "./generate.ts";
export { sha256, sha256Hex, utf8Encode } from "./hash.ts";
export * from "./lookup.ts";
export * from "./markdown.ts";
export * from "./model.ts";
export { contentHash, normalise } from "./normalise.ts";
export * from "./pin.ts";
export * from "./policy.ts";
export type * from "./ports.ts";
export * from "./privacy.ts";
export * from "./query.ts";
export * from "./registry.ts";
export * from "./render.ts";
export * from "./repair.ts";
export * from "./research.ts";
export * from "./submit.ts";
export * from "./terms.ts";
export * from "./upstream.ts";
export {
  DEFAULT_DEADLINE_MS,
  DEFAULT_MAX_AGE,
  validateDeploymentConfig,
  validateStoreConfig,
} from "./validate/config.ts";
export {
  BRANCH,
  type Issue,
  isDate,
  isDatetime,
  isPlainObject,
  parseDuration,
  type Validation,
} from "./validate/kit.ts";
export {
  isLevel,
  isProblem,
  MAX_REGEX_PATTERN,
  readXSilica,
  validateAttestRef,
  validateAttestSaid,
  validateExtract,
  validateFactSpec,
  validateLocus,
  validateSourceRecipe,
  validateVerdict,
  validateXSilica,
  XSILICA_VERSION,
  type XSilicaReading,
} from "./validate/model.ts";
export { validateProjectFile, validateRegistry } from "./validate/registry.ts";
export {
  claimedText,
  type FetchedKind,
  factFingerprint,
  isSound,
  type VerifyDeps,
  verifyFact,
} from "./verify.ts";
