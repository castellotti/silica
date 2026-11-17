// The `verify-pr` command: the independent check of a store change between two revisions.

import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type ForgeClient,
  ghForge,
  gitlabRestForge,
  glabForge,
  ownRepoMatcher,
  type ReviewOptions,
  type ReviewResult,
  renderJson,
  renderMarkdown,
  restForge,
  reviewPr,
  verifyPr,
  watch,
} from "@castellotti/review";
import { FormatStore } from "@castellotti/runtime";
import {
  bundlePrefix,
  parseGithubRemote,
  parseGitlabRemote,
  remoteUrl,
  runGit,
} from "@castellotti/writers";
import { EXIT, helped, type Io, parse, positiveInt, UsageError } from "./common.ts";

export async function verifyPrCommand(args: readonly string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    base: { type: "string" },
    head: { type: "string" },
    repo: { type: "string" },
    prefix: { type: "string" },
    "own-repo": { type: "string" },
    markdown: { type: "string" },
    deadline: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const base = values.base;
  const head = values.head;
  if (typeof base !== "string" || typeof head !== "string") {
    throw new UsageError("Usage: silica verify-pr --base <rev> --head <rev> [--repo <dir>].");
  }
  const repo = resolve(io.cwd, typeof values.repo === "string" ? values.repo : ".");
  const origin =
    typeof values["own-repo"] === "string"
      ? values["own-repo"]
      : (await runGit(["config", "--get", "remote.origin.url"], { cwd: repo, timeoutMs: 10_000 }))
          .stdout;
  const report = await verifyPr({
    repo,
    base,
    head,
    ...(typeof values.prefix === "string" ? { prefix: values.prefix.replace(/\/+$/, "") } : {}),
    ...(origin !== "" ? { ownRepo: ownRepoMatcher(origin) } : {}),
    ...(typeof values.store === "string" ? { store: values.store } : {}),
    ...(typeof values.deadline === "string"
      ? { deadlineMs: positiveInt(values.deadline, "--deadline") }
      : {}),
  });
  if (typeof values.markdown === "string") {
    await writeFile(resolve(io.cwd, values.markdown), renderMarkdown(report));
  }
  io.stdout(values.json ? renderJson(report) : renderMarkdown(report));
  return report.ok ? EXIT.ok : EXIT.failed;
}

/** Self-managed GitLab hosts, comma separated in `SILICA_GITLAB_HOSTS`. */
function gitlabHosts(env: NodeJS.ProcessEnv): string[] {
  return (env.SILICA_GITLAB_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
}

/** The forge of a repository: the REST API when a token is in the environment, else `gh`. */
async function forgeFor(
  repo: string,
  io: Io,
  ghPath: string | undefined,
  glabPath: string | undefined,
): Promise<ForgeClient> {
  const remote = await remoteUrl(repo);
  if (remote === undefined) throw new UsageError("The repository has no origin remote.");
  const lab = parseGitlabRemote(remote, gitlabHosts(io.env));
  if (lab !== undefined) {
    const labToken = io.env.SILICA_GITLAB_TOKEN ?? io.env.GITLAB_TOKEN;
    return labToken
      ? { ...gitlabRestForge({ ...lab, token: labToken }), remote }
      : { ...glabForge({ ...lab, cwd: repo, ...(glabPath ? { command: glabPath } : {}) }), remote };
  }
  const parsed = parseGithubRemote(remote);
  const token = io.env.SILICA_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN ?? io.env.GH_TOKEN;
  if (parsed !== undefined && token) {
    return { ...restForge({ owner: parsed.owner, name: parsed.name, token }), remote };
  }
  return ghForge({ cwd: repo, remote, ...(ghPath ? { path: ghPath } : {}) });
}

function describe(r: ReviewResult): string {
  const lines = [renderMarkdown(r.report)];
  const did = [
    r.posted && "posted the report",
    r.approved && "approved",
    r.merged && "merged",
  ].filter(Boolean);
  if (did.length > 0) lines.push(`Silica ${did.join(", ")} on pull request #${r.pr.number}.`, "");
  if (r.refused) lines.push(`Not done: ${r.refused}.`, "");
  return lines.join("\n");
}

export async function reviewCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    repo: { type: "string" },
    post: { type: "boolean" },
    approve: { type: "boolean" },
    merge: { type: "boolean" },
    override: { type: "string" },
    watch: { type: "boolean" },
    once: { type: "boolean" },
    interval: { type: "string" },
    gh: { type: "string" },
    glab: { type: "string" },
  });
  if (helped(values, io)) return EXIT.ok;
  const repo = resolve(io.cwd, typeof values.repo === "string" ? values.repo : ".");
  const forge = await forgeFor(
    repo,
    io,
    typeof values.gh === "string" ? values.gh : undefined,
    typeof values.glab === "string" ? values.glab : undefined,
  );
  const prefix = ((await bundlePrefix(repo)) ?? "").replace(/\/+$/, "");
  const config = await new FormatStore({ id: "main", root: join(repo, prefix) })
    .config()
    .catch(() => undefined);
  const base: ReviewOptions = {
    repo,
    forge,
    ...(prefix !== "" ? { prefix } : {}),
    // When the setting cannot be read, no runner merges.
    automerge: config ? config.write.automerge : ("never" as const),
  };
  if (values.watch) {
    if (positionals.length > 0) throw new UsageError("--watch takes no pull request number.");
    await watch({
      ...base,
      merge: values.merge === true,
      once: values.once === true,
      ...(typeof values.interval === "string"
        ? { intervalMs: positiveInt(values.interval, "--interval") * 1000 }
        : {}),
      onResult: (r) => io.stdout(describe(r)),
      onError: (n, e) =>
        io.stderr(`silica: pull request #${n}: ${e instanceof Error ? e.message : String(e)}\n`),
    });
    return EXIT.ok;
  }
  const number = positionals[0];
  if (number === undefined || positionals.length > 1 || !/^[1-9]\d*$/.test(number)) {
    throw new UsageError(
      'Usage: silica review <pr-number> [--post] [--approve] [--merge] [--override "<reason>"] | --watch [--merge] [--once].',
    );
  }
  if (
    values.override !== undefined &&
    (typeof values.override !== "string" || values.override.trim() === "")
  ) {
    throw new UsageError("--override needs a reason.");
  }
  const result = await reviewPr(
    {
      ...base,
      post: values.post === true,
      approve: values.approve === true,
      merge: values.merge === true,
      ...(typeof values.override === "string" ? { override: values.override } : {}),
    },
    Number(number),
  );
  io.stdout(values.json ? renderJson(result.report) : describe(result));
  return result.report.ok && result.refused === undefined ? EXIT.ok : EXIT.failed;
}
