// Upstream proposals (`silica_propose`, `silica propose`): a person's attested fact, proposed as an
// edit to a markdown section of a repository the deployment lists, through that repository's
// writer. Silica reads the file itself, applies the caller's edit, and proposes it only if the
// edited section holds the fact's value, since a change that does not could never promote it.

import {
  type AllowRule,
  applyUpstreamEdit,
  BRANCH,
  type Clock,
  checkTextPrivacy,
  type DeploymentConfig,
  type FactKey,
  type Fetched,
  type FetchFailure,
  isAllowedBy,
  parseFactKey,
  planFact,
  type SourceRecipe,
  type StoreConfig,
  sameGitRepo,
  type UpstreamEdit,
  type UpstreamRecord,
  type UpstreamRepo,
  upstreamBranch,
  upstreamPathProblem,
  upstreamText,
  validateUpstreamEdit,
  type WriteOutcome,
  type Writer,
  wholeSeconds,
} from "@castellotti/core";
import type { BundleStore } from "@castellotti/store-okf";
import {
  bundlePrefix,
  githubWriter,
  gitlabWriter,
  localGitWriter,
  parseGithubRemote,
  parseGitlabRemote,
  pushUrl,
  remoteUrl,
  tokenSource,
  unavailable,
} from "@castellotti/writers";
import { githubAuthFromEnv } from "./github-auth.ts";

export interface ProposeRequest {
  /** Store id; default: the first store. */
  store?: string;
  /** The key of an attested fact. */
  fact: string;
  /** The file to edit: a listed repository, a markdown path in it, and optionally the branch. */
  target: { repo: string; path: string; ref?: string };
  /** The edit, as the caller wrote it (see `validateUpstreamEdit`). */
  edit: unknown;
  deadlineMs?: number;
}

export type ProposeOutcome = "proposed" | "rejected" | "refused";

export type ProposeReason =
  | "invalid"
  | "not-configured"
  | "repo-not-listed"
  | "unknown-fact"
  | "not-attested"
  | "lapsed"
  | "source-not-allowed"
  | "source-unreachable"
  | "edit-failed"
  | "extract-failed"
  | "no-terms"
  | "not-in-source"
  | "cannot-write";

export interface ProposeResult {
  store: string;
  outcome: ProposeOutcome;
  reason?: ProposeReason;
  /** One plain sentence. */
  detail: string;
  key?: string;
  /** How the fact could be checked against the edited section. */
  mode?: "derived" | "pinned";
  missingTerms?: string[];
  /** Where the edit goes. */
  target?: { repo: string; path: string; heading: string; level: number; base?: string };
  /** What the repository's writer did. */
  proposal?: Pick<WriteOutcome, "status" | "url" | "branch" | "detail">;
}

export interface UpstreamContext {
  storeId: string;
  okf: BundleStore;
  write: StoreConfig["write"];
  allowRegex: boolean;
  repos: readonly UpstreamRepo[];
  egress: readonly AllowRule[] | undefined;
  clock: Clock;
  parseYaml: (text: string) => unknown;
  deadlineMs: number;
  /** Reads the file through the git fetcher, as a source would be read. */
  fetch(
    repo: UpstreamRepo,
    recipe: SourceRecipe,
    expiresAt: number,
  ): Promise<Fetched | FetchFailure>;
  /** The repository's writer, under the deployment's write policy. */
  writer(repo: UpstreamRepo, base: string | undefined): Writer;
  record(record: UpstreamRecord): Promise<void>;
}

const sentence = (text: string, max = 300): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};

/** Proposes a person's attested fact to the repository and section the caller names. */
export async function proposeUpstream(
  ctx: UpstreamContext,
  request: ProposeRequest,
): Promise<ProposeResult> {
  const store = ctx.storeId;
  const no = (
    outcome: ProposeOutcome,
    reason: ProposeReason,
    detail: string,
    extra: Partial<ProposeResult> = {},
  ): ProposeResult => ({ store, outcome, reason, detail, ...extra });
  const invalid = (detail: string) => no("rejected", "invalid", detail);

  if (ctx.repos.length === 0) {
    return no(
      "refused",
      "not-configured",
      "This deployment lists no repositories for upstream proposals.",
    );
  }
  const parsed = parseFactKey(typeof request.fact === "string" ? request.fact : "");
  if (!parsed.ok) return invalid("The fact must be a fact key (concept#fact).");
  const key = request.fact as FactKey;
  const edit = validateUpstreamEdit(request.edit);
  if (!edit.ok) return invalid(edit.detail);
  const target = request.target;
  if (typeof target?.repo !== "string" || typeof target.path !== "string") {
    return invalid("The target needs the repository and the path of the file.");
  }
  const pathProblem = upstreamPathProblem(target.path);
  if (pathProblem !== undefined) return invalid(pathProblem);
  if (target.ref !== undefined && (typeof target.ref !== "string" || !BRANCH.test(target.ref))) {
    return invalid("The ref must be a plain branch name.");
  }
  const attribution = { attribution: ctx.write.attribution };
  // The heading and the text go into another repository and its pull request: they pass the same
  // check as the pull request's own text.
  if (
    [edit.value.heading, edit.value.text, target.path].some(
      (t) => checkTextPrivacy(t, "pr-body", attribution).length > 0,
    )
  ) {
    return invalid(
      "The edit holds something that must not be written (an address, or a label such as 'email:').",
    );
  }

  const repo = ctx.repos.find((r) => r.repo === target.repo || sameGitRepo(r.repo, target.repo));
  if (repo === undefined) {
    return no(
      "refused",
      "repo-not-listed",
      "The repository is not one this deployment proposes to.",
    );
  }

  const fact = (await ctx.okf.snapshot()).getFact(key);
  if (fact === undefined)
    return no("rejected", "unknown-fact", `The store has no fact ${key}.`, { key });
  if (fact.mode !== "attested" || fact.attest === undefined || fact.state !== "present") {
    return no(
      "rejected",
      "not-attested",
      "Only a fact that is a person's word (attested) is proposed upstream.",
      {
        key,
      },
    );
  }
  const now = ctx.clock.now();
  if (Date.parse(fact.attest.expires) <= now.getTime()) {
    return no("rejected", "lapsed", "The person's word has lapsed; renew it before proposing it.", {
      key,
    });
  }

  const base = target.ref ?? repo.base;
  const recipe: SourceRecipe = {
    kind: "git",
    repo: repo.repo,
    path: target.path,
    ...(base !== undefined ? { ref: base } : {}),
  };
  // The listing is the repository's own allowlist; the deployment's bound still applies.
  if (ctx.egress !== undefined && !isAllowedBy(recipe, ctx.egress)) {
    return no(
      "refused",
      "source-not-allowed",
      "The repository is not on the deployment's egress.allow, so it was not read.",
      {
        key,
      },
    );
  }
  const expiresAt = now.getTime() + (request.deadlineMs ?? ctx.deadlineMs);
  let fetched: Fetched | FetchFailure;
  try {
    fetched = await ctx.fetch(repo, recipe, expiresAt);
  } catch (e) {
    fetched = {
      ok: false,
      reason: "unreachable",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
  if (!fetched.ok) {
    return no(
      "rejected",
      "source-unreachable",
      `The file could not be read: ${sentence(fetched.detail)}.`,
      {
        key,
      },
    );
  }

  const applied = applyUpstreamEdit(fetched.text, edit.value as UpstreamEdit);
  if (!applied.ok) return no("rejected", "edit-failed", applied.detail, { key });
  const where = {
    repo: repo.repo,
    path: target.path,
    heading: applied.heading,
    level: applied.level,
    ...(base !== undefined ? { base } : {}),
  };
  const { mode: _m, extract: _e, pin: _p, unpinned: _u, attest: _a, ...rest } = fact;
  const plan = planFact({
    fact: { ...rest, source: recipe },
    extract: { kind: "md-section", heading: applied.heading, level: applied.level },
    text: applied.text,
    rev: fetched.rev,
    now,
    extractOptions: { allowRegex: ctx.allowRegex, parseYaml: ctx.parseYaml },
  });
  if (!plan.ok) {
    return no(
      "rejected",
      plan.reason,
      `The edited section does not hold the fact's value, so it could never check it: ${plan.detail}`,
      { key, target: where, ...(plan.missingTerms ? { missingTerms: plan.missingTerms } : {}) },
    );
  }

  const branch = upstreamBranch(
    key,
    { repo: repo.repo, path: target.path, ...(base !== undefined ? { base } : {}) },
    edit.value as UpstreamEdit,
  );
  const text = upstreamText({
    store,
    fact,
    attest: fact.attest,
    edit: applied,
    mode: plan.mode,
    target: { repo: repo.repo, path: target.path, ...(base !== undefined ? { base } : {}) },
    credit: ctx.write.attribution === "credit",
  });
  if (
    checkTextPrivacy(text.body, "pr-body", attribution).length > 0 ||
    checkTextPrivacy(`${text.title}\n${text.commitMessage}`, "commit-message", attribution).length >
      0
  ) {
    return no(
      "rejected",
      "invalid",
      "The proposal's text holds something that must not be written.",
      { key },
    );
  }
  const outcome = await ctx
    .writer(repo, base)
    .propose(
      {
        store,
        repo: repo.repo,
        changes: [],
        edits: [{ path: target.path, previous: fetched.text, next: applied.text }],
        branch,
        automerge: false,
        ...text,
      },
      { expiresAt },
    )
    .catch(
      (e): WriteOutcome => ({
        status: "failed",
        detail: e instanceof Error ? e.message : String(e),
      }),
    );
  const proposal = {
    status: outcome.status,
    ...(outcome.url !== undefined ? { url: outcome.url } : {}),
    branch: outcome.branch ?? branch,
    detail: outcome.detail,
  };
  if (outcome.status === "failed" || outcome.status === "disabled" || outcome.status === "recipe") {
    return no(
      outcome.status === "failed" ? "rejected" : "refused",
      "cannot-write",
      `The change could not be proposed: ${sentence(outcome.detail)}`,
      { key, mode: plan.mode, target: where, proposal },
    );
  }
  // State is a convenience for promotion: a proposal that was made stands without it.
  await ctx
    .record({
      store,
      key,
      ...where,
      branch: proposal.branch,
      ...(proposal.url !== undefined ? { url: proposal.url } : {}),
      at: wholeSeconds(now),
    })
    .catch(() => undefined);
  return {
    store,
    outcome: "proposed",
    detail:
      outcome.status === "pr-opened"
        ? `Proposed to ${repo.repo} (${target.path}, section "${applied.heading}"): ${outcome.url ?? outcome.detail}`
        : `Proposed to ${repo.repo} (${target.path}, section "${applied.heading}"): ${sentence(outcome.detail)}`,
    key,
    mode: plan.mode,
    target: where,
    proposal,
  };
}

export interface WriterSettings {
  credentials: DeploymentConfig["credentials"];
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** For tests: the HTTP client the GitHub and GitLab writers use. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * The GitHub or GitLab writer of a remote, with the deployment's credentials: GitLab for gitlab.com
 * and the hosts `credentials.gitlab.hosts` lists, GitHub for github.com. `only` insists on one.
 */
export function forgeWriter(
  remote: string | undefined,
  settings: WriterSettings & {
    base?: string;
    pathPrefix: string;
    only?: "github" | "gitlab";
    /** What the remote is, for messages ("The store's remote"). */
    what: string;
  },
): Writer {
  const { credentials, env, now } = settings;
  const http = settings.fetch !== undefined ? { fetch: settings.fetch } : {};
  const placed = {
    ...(settings.base !== undefined ? { base: settings.base } : {}),
    pathPrefix: settings.pathPrefix,
    now,
    ...http,
  };
  const gitlab = credentials.gitlab;
  const lab =
    remote === undefined || settings.only === "github"
      ? undefined
      : parseGitlabRemote(remote, gitlab?.hosts ?? []);
  if (lab !== undefined) {
    const token = gitlab === undefined ? undefined : env[gitlab.tokenEnv];
    if (!token) {
      return unavailable(
        "No GitLab credential is available (credentials.gitlab in the deployment config, and its environment variable).",
      );
    }
    return gitlabWriter({ project: lab, token: async () => token, ...placed });
  }
  if (settings.only === "gitlab") {
    return unavailable(
      `${settings.what} is not a GitLab repository (gitlab.com, or a host credentials.gitlab.hosts lists).`,
    );
  }
  const repo = remote === undefined ? undefined : parseGithubRemote(remote);
  const auth = githubAuthFromEnv(credentials.github, env);
  if (repo === undefined || auth === undefined) {
    return unavailable(
      repo === undefined
        ? `${settings.what} is not a ${settings.only === "github" ? "GitHub" : "GitHub or GitLab"} repository, so the bot writer cannot propose changes.`
        : "No GitHub credential is available (credentials.github in the deployment config, and its environment variable).",
    );
  }
  return githubWriter({ repo, token: tokenSource(auth, { now, ...http }), ...placed });
}

/**
 * The writer of a listed upstream repository: `local-git` in its checkout (which must be the root of
 * a clone whose `origin` is the repository), or the GitHub or GitLab API with the deployment's
 * credentials, like a store's bot writer.
 */
export async function upstreamWriter(
  repo: UpstreamRepo,
  settings: WriterSettings & { base?: string; worktrees: string; gh?: string | null },
): Promise<Writer> {
  if (repo.writer !== "local-git") {
    return forgeWriter(repo.repo, {
      ...settings,
      pathPrefix: "",
      only: repo.writer,
      what: "The repository",
    });
  }
  const checkout = repo.checkout;
  if (checkout === undefined)
    return unavailable("The local-git writer needs the repository's checkout.");
  const [prefix, origin, push] = await Promise.all([
    bundlePrefix(checkout),
    remoteUrl(checkout),
    pushUrl(checkout),
  ]);
  if (prefix === undefined)
    return unavailable(`The checkout of ${repo.repo} is not a git repository.`);
  if (prefix !== "")
    return unavailable(`The checkout of ${repo.repo} must be the root of its clone.`);
  // Where git pushes can differ from where it fetches (`pushurl`, `insteadOf`): both must be it.
  const isRepo = (url: string | undefined) =>
    url !== undefined && (url === repo.repo || sameGitRepo(url, repo.repo));
  if (!isRepo(origin) || !isRepo(push)) {
    return unavailable(`The checkout's origin is not ${repo.repo}.`);
  }
  return localGitWriter({
    repo: checkout,
    worktrees: settings.worktrees,
    now: settings.now,
    ...(settings.base !== undefined ? { base: settings.base } : {}),
    ...(settings.gh !== undefined ? { gh: settings.gh } : {}),
  });
}
