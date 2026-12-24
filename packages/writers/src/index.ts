/** Name of this package, as published. */
export const PACKAGE_NAME = "@castellotti/writers";

export {
  appJwt,
  GITHUB_API,
  type GithubAuth,
  type GithubOptions,
  type GithubRepo,
  githubWriter,
  parseGithubRemote,
  type TokenSource,
  tokenSource,
} from "./github.ts";
export {
  type GitlabOptions,
  type GitlabProject,
  gitlabWriter,
  parseGitlabRemote,
} from "./gitlab.ts";
export {
  bundlePrefix,
  defaultBranch,
  type LocalGitOptions,
  localGitWriter,
  pushUrl,
  remoteUrl,
} from "./local-git.ts";
export { previewOf, type RecipeOptions, recipeOf, recipeWriter, unavailable } from "./recipe.ts";
export { gh as runGh, git as runGit, type Ran, type RunOptions } from "./run.ts";
