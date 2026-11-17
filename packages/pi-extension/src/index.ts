/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/pi-extension";

import { createSilicaExtension } from "./extension.ts";

export {
  CONFIG_FILE,
  type Loaded,
  type LoadOptions,
  loadSettings,
  type Settings,
} from "./config.ts";
export { createSilicaExtension, type ExtensionOptions, SERVER_NAME } from "./extension.ts";
export { registerTools, type ToolHost } from "./tools.ts";

/** What Pi loads: the extension with the agent directory and environment of this process. */
export default createSilicaExtension();
