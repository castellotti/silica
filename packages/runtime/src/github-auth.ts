// The GitHub credential a deployment names, read from the environment (the config holds only the
// names of the variables).

import type { GithubCredentials } from "@silica/core";
import type { GithubAuth } from "@silica/writers";

/** The credential, or undefined when none is configured or a variable it needs is empty. */
export function githubAuthFromEnv(
  credentials: GithubCredentials | undefined,
  env: NodeJS.ProcessEnv,
): GithubAuth | undefined {
  if (credentials === undefined) return undefined;
  if ("tokenEnv" in credentials) {
    const token = env[credentials.tokenEnv];
    return token ? { token } : undefined;
  }
  const { idEnv, keyEnv, installationEnv } = credentials.app;
  const id = env[idEnv];
  const privateKey = env[keyEnv];
  const installation = env[installationEnv];
  return id && privateKey && installation ? { app: { id, privateKey, installation } } : undefined;
}
