// The `github` writer: the change as a branch, commits and a pull request made through the GitHub
// REST API with a token the deployment holds (a personal or fine-grained token, or a GitHub App's
// installation token). Auto-merge is requested only when the request allows it and the repository
// offers it; otherwise the pull request is simply left for review.
//
// Endpoints (docs.github.com, REST version 2022-11-28):
//   GET  /repos/{o}/{r}                         default branch
//   GET  /repos/{o}/{r}/git/ref/heads/{name}    a branch's commit
//   POST /repos/{o}/{r}/git/refs                create a branch
//   PATCH /repos/{o}/{r}/git/refs/heads/{name}  move a branch (force)
//   GET  /repos/{o}/{r}/contents/{path}?ref=    a file and its blob sha
//   PUT  /repos/{o}/{r}/contents/{path}         create or update a file (a commit on the branch)
//   GET  /repos/{o}/{r}/pulls?head=&state=open  find a pull request
//   POST /repos/{o}/{r}/pulls                   open a pull request
//   POST /graphql   enablePullRequestAutoMerge  (auto-merge has no REST endpoint)
//   POST /app/installations/{id}/access_tokens  an App's installation token (RS256 JWT)

import { createSign } from "node:crypto";
import type { Deadline, WriteOutcome, WriteRequest, Writer } from "@castellotti/core";
import { onBase } from "./base.ts";

export const GITHUB_API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const BRANCH = /^silica\/[a-z0-9-]+$/;

export interface GithubRepo {
  owner: string;
  name: string;
}

/** `owner/name` of a GitHub remote (https or ssh form), or undefined for any other host. */
export function parseGithubRemote(url: string): GithubRepo | undefined {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  const [, owner, name] = match ?? [];
  return owner !== undefined && name !== undefined ? { owner, name } : undefined;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Returns a token valid now. May contact GitHub (an App's installation token). */
export type TokenSource = () => Promise<string>;

export type GithubAuth =
  | { token: string }
  | { app: { id: string; privateKey: string; installation: string } };

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

/** The JWT an App signs to ask for an installation token: RS256, valid for under 10 minutes. */
export function appJwt(app: { id: string; privateKey: string }, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60; // a minute back, for clock drift
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: app.id }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${claims}`);
  // An environment variable often holds the PEM with `\n` written out.
  const key = app.privateKey.replaceAll("\\n", "\n");
  return `${head}.${claims}.${signer.sign(key).toString("base64url")}`;
}

/** A token source for a fixed token, or for an App (the installation token is cached). */
export function tokenSource(
  auth: GithubAuth,
  options: { apiUrl?: string; fetch?: Fetch; now?: () => number } = {},
): TokenSource {
  if ("token" in auth) return async () => auth.token;
  const app = auth.app;
  const api = options.apiUrl ?? GITHUB_API;
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { token: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  async function mint(): Promise<string> {
    const res = await send(
      `${api}/app/installations/${encodeURIComponent(app.installation)}/access_tokens`,
      {
        method: "POST",
        headers: headers(appJwt(app, now())),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (res.status !== 201) throw new Error(`GitHub refused the App (HTTP ${res.status})`);
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (typeof body.token !== "string") throw new Error("GitHub gave no installation token");
    const expires = Date.parse(body.expires_at ?? "");
    cached = { token: body.token, until: (Number.isFinite(expires) ? expires : now()) - 60_000 };
    return body.token;
  }
  return () => {
    if (cached !== undefined && cached.until > now()) return Promise.resolve(cached.token);
    pending ??= mint().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

function headers(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": API_VERSION,
    "user-agent": "silica",
  };
}

export interface GithubOptions {
  repo: GithubRepo;
  token: TokenSource;
  /** Default: the repository's default branch. */
  base?: string;
  /** Where the bundle sits in the repository, with a trailing `/`; empty at the root. */
  pathPrefix?: string;
  apiUrl?: string;
  fetch?: Fetch;
  /** Epoch milliseconds on the clock the deadline is measured on. */
  now?: () => number;
}

class GithubError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function githubWriter(options: GithubOptions): Writer {
  return {
    kind: "github",
    async propose(req, deadline): Promise<WriteOutcome> {
      try {
        return await propose(options, req, deadline);
      } catch (e) {
        if (e instanceof GithubError) return { status: "failed", detail: e.message };
        // Unknown errors may echo a header or key; only fixed text is reported.
        return { status: "failed", detail: "the GitHub request failed unexpectedly" };
      }
    },
  };
}

function describe(status: number): string {
  if (status === 401) return "the credential was refused (HTTP 401)";
  if (status === 403) return "permission denied (HTTP 403)";
  if (status === 404) return "not found, or no access (HTTP 404)";
  if (status === 422) return "GitHub rejected the request (HTTP 422)";
  return `HTTP ${status}`;
}

async function propose(
  o: GithubOptions,
  req: WriteRequest,
  deadline: Deadline,
): Promise<WriteOutcome> {
  if (!BRANCH.test(req.branch))
    throw new GithubError(`${req.branch} is not a Silica branch name`, 0);
  const api = o.apiUrl ?? GITHUB_API;
  const send = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const repo = `${api}/repos/${encodeURIComponent(o.repo.owner)}/${encodeURIComponent(o.repo.name)}`;
  const token = await o.token();

  const call = async (
    method: string,
    url: string,
    body?: unknown,
    accept: readonly number[] = [],
  ): Promise<{ status: number; data: unknown }> => {
    const left = deadline.expiresAt - now();
    if (left <= 0) throw new GithubError("the time limit was reached", 0);
    const res = await send(url, {
      method,
      headers: {
        ...headers(token),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(Math.min(left, 30_000)),
    });
    const data: unknown = await res.json().catch(() => undefined);
    if (!res.ok && !accept.includes(res.status)) {
      throw new GithubError(
        `${method} ${new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "")} failed: ${describe(res.status)}`,
        res.status,
      );
    }
    return { status: res.status, data };
  };
  const field = (data: unknown, ...path: string[]): unknown => {
    let at: unknown = data;
    for (const key of path)
      at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined;
    return at;
  };

  const existing = async (): Promise<WriteOutcome | undefined> => {
    const found = await call(
      "GET",
      `${repo}/pulls?state=open&head=${encodeURIComponent(`${o.repo.owner}:${req.branch}`)}`,
    );
    const first = Array.isArray(found.data) ? found.data[0] : undefined;
    const url = field(first, "html_url");
    return typeof url === "string"
      ? {
          status: "pr-opened",
          url,
          branch: req.branch,
          detail: "A pull request for this change is already open.",
        }
      : undefined;
  };

  const open = await existing();
  if (open) return open;

  const base = o.base ?? String(field((await call("GET", repo)).data, "default_branch") ?? "main");
  const baseSha = field(
    (await call("GET", `${repo}/git/ref/heads/${segments(base)}`)).data,
    "object",
    "sha",
  );
  if (typeof baseSha !== "string")
    throw new GithubError(`the base branch ${base} has no commit`, 0);

  // The branch is Silica's own: a stale one of the same name is moved to the base.
  const have = await call("GET", `${repo}/git/ref/heads/${segments(req.branch)}`, undefined, [404]);
  if (have.status === 404) {
    await call("POST", `${repo}/git/refs`, { ref: `refs/heads/${req.branch}`, sha: baseSha });
  } else {
    await call("PATCH", `${repo}/git/refs/heads/${segments(req.branch)}`, {
      sha: baseSha,
      force: true,
    });
  }

  const prefix = o.pathPrefix ?? "";
  for (const edit of req.edits) {
    const path = segments(`${prefix}${edit.path}`);
    const current = await call(
      "GET",
      `${repo}/contents/${path}?ref=${encodeURIComponent(req.branch)}`,
      undefined,
      [404],
    );
    let sha: string | undefined;
    let next = edit.next;
    if (current.status !== 404) {
      if (Array.isArray(current.data) || field(current.data, "encoding") !== "base64") {
        throw new GithubError(`${edit.path} cannot be read through the GitHub contents API`, 0);
      }
      sha = field(current.data, "sha") as string | undefined;
      const text = Buffer.from(String(field(current.data, "content") ?? ""), "base64").toString(
        "utf8",
      );
      const written = edit.previous === null ? undefined : onBase(text, edit.previous, edit.next);
      if (written === undefined) {
        throw new GithubError(
          `${edit.path} differs on ${base} from the copy the change was made on`,
          0,
        );
      }
      next = written;
    } else if (edit.previous !== null) {
      throw new GithubError(`${edit.path} is not on ${base}, where the change expected it`, 0);
    }
    await call("PUT", `${repo}/contents/${path}`, {
      message: req.commitMessage,
      content: Buffer.from(next, "utf8").toString("base64"),
      branch: req.branch,
      ...(sha !== undefined ? { sha } : {}),
    });
  }

  const made = await call(
    "POST",
    `${repo}/pulls`,
    { title: req.title, head: req.branch, base, body: req.body },
    [422],
  );
  if (made.status === 422) {
    // Most likely a pull request appeared in the meantime.
    const found = await existing();
    if (found) return found;
    throw new GithubError(`opening the pull request failed: ${describe(422)}`, 422);
  }
  const url = field(made.data, "html_url");
  if (typeof url !== "string") throw new GithubError("GitHub gave no pull request address", 0);

  let detail = "A pull request was opened.";
  const nodeId = field(made.data, "node_id");
  if (req.automerge && typeof nodeId === "string") {
    try {
      const auto = await call("POST", `${api}/graphql`, {
        query:
          "mutation($id: ID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH}) { pullRequest { number } } }",
        variables: { id: nodeId },
      });
      detail = Array.isArray(field(auto.data, "errors"))
        ? "A pull request was opened. Auto-merge is not available for it, so it waits for review."
        : "A pull request was opened with auto-merge requested; the same credential proposed it, so the check must be run by a reviewer.";
    } catch {
      // Auto-merge is a convenience: without it the pull request waits for review.
      detail =
        "A pull request was opened. Auto-merge could not be requested, so it waits for review.";
    }
  }
  return { status: "pr-opened", url, branch: req.branch, detail };
}

/** A ref name as URL path segments: each part encoded, the slashes kept. */
function segments(name: string): string {
  return name.split("/").map(encodeURIComponent).join("/");
}
