/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/store-obsidian";

export {
  cloneSidecar,
  emptySidecar,
  parseSidecar,
  renderSidecar,
  SIDECAR_FILE,
  type Sidecar,
  type SidecarNote,
} from "./sidecar.ts";
export { VaultStore, type VaultStoreOptions } from "./store.ts";
export { isVaultPath, readVault, type Scope, type Vault, type VaultSnapshot } from "./vault.ts";
export { flattenWikilinks } from "./wikilinks.ts";
export { applyVaultChange } from "./write.ts";
