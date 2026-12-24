// The `gitlab` writer: the change as a branch, one commit and a merge request made through the
// GitLab REST API (v4) with a token the deployment holds (a project, group or personal access
// token with the `api` scope). It is the counterpart of the `github` writer.
//
// Endpoints (docs.gitlab.com/api, checked 2026-11):
//   GET  /projects/:id                                  default branch
//   GET  /projects/:id/repository/branches/:name        a branch's commit
//   GET  /projects/:id/repository/files/:path?ref=      a file (base64 content), 404 if absent
//   POST /projects/:id/repository/commits               a commit with several file actions; with
//                                                       `start_sha` and `force` it also (re)creates
//                                                       the branch from the base
//   GET  /projects/:id/merge_requests?state=opened&source_branch=   find a merge request
//   POST /projects/:id/merge_requests                   open a merge request
//   PUT  /projects/:id/merge_requests/:iid/merge        merge when the pipeline succeeds
//
// `:id` is the URL-encoded `group/subgroup/project` path. The token goes in `PRIVATE-TOKEN`.

import type { Deadline, WriteOutcome, WriteRequest, Writer } from "@castellotti/core";
import { onBase } from "./base.ts";
import type { TokenSource } from "./github.ts";

const BRANCH = /^silica\/[a-z0-9-]+$/;
const DEFAULT_HOST = "gitlab.com";

export interface GitlabProject {
  host: string;
  /** `group/subgroup/project` */
  path: string;
}

/**
 * The host and project path of a GitLab remote (https or ssh form), or undefined for a host that is
 * neither gitlab.com nor one of `hosts` (self-managed instances the deployment names).
 */
export function parseGitlabRemote(
  url: string,
  hosts: readonly string[] = [],
): GitlabProject | undefined {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+(?::\d+)?)\/|git@([A-Za-z0-9.-]+):|ssh:\/\/git@([A-Za-z0-9.-]+)(?::\d+)?\/)((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  const host = (match?.[1] ?? match?.[2] ?? match?.[3])?.toLowerCase();
  const path = match?.[4];
  if (host === undefined || path === undefined) return undefined;
  const allowed = [DEFAULT_HOST, ...hosts.map((h) => h.toLowerCase())];
  // An https remote may carry a port; the credential names the host with the same port.
  if (!allowed.includes(host)) return undefined;
  return { host, path };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface GitlabOptions {
  project: GitlabProject;
  token: TokenSource;
  /** Default: the project's default branch. */
  base?: string;
  /** Where the bundle sits in the repository, with a trailing `/`; empty at the root. */
  pathPrefix?: string;
  /** Default: `https://<host>/api/v4`. */
  apiUrl?: string;
  fetch?: Fetch;
  /** Epoch milliseconds on the clock the deadline is measured on. */
  now?: () => number;
  /** Waits between looks for the pipeline. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

class GitlabError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function gitlabWriter(options: GitlabOptions): Writer {
  return {
    kind: "gitlab",
    async propose(req, deadline): Promise<WriteOutcome> {
      try {
        return await propose(options, req, deadline);
      } catch (e) {
        if (e instanceof GitlabError) return { status: "failed", detail: e.message };
        // Unknown errors may echo a header or key; only fixed text is reported.
        return { status: "failed", detail: "the GitLab request failed unexpectedly" };
      }
    },
  };
}

function describe(status: number): string {
  if (status === 401) return "the credential was refused (HTTP 401)";
  if (status === 403) return "permission denied (HTTP 403)";
  if (status === 404) return "not found, or no access (HTTP 404)";
  if (status === 409) return "GitLab reports a conflict (HTTP 409)";
  if (status === 400 || status === 422) return `GitLab rejected the request (HTTP ${status})`;
  return `HTTP ${status}`;
}

async function propose(
  o: GitlabOptions,
  req: WriteRequest,
  deadline: Deadline,
): Promise<WriteOutcome> {
  if (!BRANCH.test(req.branch))
    throw new GitlabError(`${req.branch} is not a Silica branch name`, 0);
  const api = o.apiUrl ?? `https://${o.project.host}/api/v4`;
  const send = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const project = `${api}/projects/${encodeURIComponent(o.project.path)}`;
  const token = await o.token();

  const call = async (
    method: string,
    url: string,
    body?: unknown,
    accept: readonly number[] = [],
  ): Promise<{ status: number; data: unknown }> => {
    const left = deadline.expiresAt - now();
    if (left <= 0) throw new GitlabError("the time limit was reached", 0);
    const res = await send(url, {
      method,
      headers: {
        "private-token": token,
        accept: "application/json",
        "user-agent": "silica",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(Math.min(left, 30_000)),
    });
    const data: unknown = await res.json().catch(() => undefined);
    if (!res.ok && !accept.includes(res.status)) {
      throw new GitlabError(
        `${method} ${new URL(url).pathname.replace(/^.*?\/projects\/[^/]+/, "")} failed: ${describe(res.status)}`,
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

  const base =
    o.base ?? String(field((await call("GET", project)).data, "default_branch") ?? "main");

  const existing = async (): Promise<WriteOutcome | undefined> => {
    const found = await call(
      "GET",
      `${project}/merge_requests?state=opened&source_branch=${encodeURIComponent(req.branch)}&target_branch=${encodeURIComponent(base)}`,
    );
    const first = Array.isArray(found.data) ? found.data[0] : undefined;
    const url = field(first, "web_url");
    return typeof url === "string"
      ? {
          status: "pr-opened",
          url,
          branch: req.branch,
          detail: "A merge request for this change is already open.",
        }
      : undefined;
  };

  const open = await existing();
  if (open) return open;

  const baseSha = field(
    (await call("GET", `${project}/repository/branches/${encodeURIComponent(base)}`)).data,
    "commit",
    "id",
  );
  if (typeof baseSha !== "string")
    throw new GitlabError(`the base branch ${base} has no commit`, 0);

  const prefix = o.pathPrefix ?? "";
  const actions = await Promise.all(
    req.edits.map(async (edit): Promise<Record<string, string>> => {
      const path = `${prefix}${edit.path}`;
      const current = await call(
        "GET",
        `${project}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(baseSha)}`,
        undefined,
        [404],
      );
      const absent = current.status === 404;
      let next = edit.next;
      if (!absent) {
        if (field(current.data, "encoding") !== "base64") {
          throw new GitlabError(`${edit.path} cannot be read through the GitLab files API`, 0);
        }
        const text = Buffer.from(String(field(current.data, "content") ?? ""), "base64").toString(
          "utf8",
        );
        const written = edit.previous === null ? undefined : onBase(text, edit.previous, edit.next);
        if (written === undefined) {
          throw new GitlabError(
            `${edit.path} differs on ${base} from the copy the change was made on`,
            0,
          );
        }
        next = written;
      } else if (edit.previous !== null) {
        throw new GitlabError(`${edit.path} is not on ${base}, where the change expected it`, 0);
      }
      return {
        action: absent ? "create" : "update",
        file_path: path,
        content: Buffer.from(next, "utf8").toString("base64"),
        encoding: "base64",
      };
    }),
  );

  // One commit on the base's tip. `force` moves a stale branch of the same name (Silica's own) to it.
  await call("POST", `${project}/repository/commits`, {
    branch: req.branch,
    start_sha: baseSha,
    force: true,
    commit_message: req.commitMessage,
    actions,
  });

  const made = await call(
    "POST",
    `${project}/merge_requests`,
    {
      source_branch: req.branch,
      target_branch: base,
      title: req.title,
      description: req.body,
      remove_source_branch: true,
    },
    [409, 422],
  );
  if (made.status === 409 || made.status === 422) {
    // Most likely a merge request appeared in the meantime.
    const found = await existing();
    if (found) return found;
    throw new GitlabError(
      `opening the merge request failed: ${describe(made.status)}`,
      made.status,
    );
  }
  const url = field(made.data, "web_url");
  const iid = field(made.data, "iid");
  if (typeof url !== "string" || typeof iid !== "number")
    throw new GitlabError("GitLab gave no merge request address", 0);

  let detail = "A merge request was opened.";
  if (req.automerge) detail = await autoMerge();
  return { status: "pr-opened", url, branch: req.branch, detail };

  /**
   * "Merge when the pipeline succeeds" merges at once when the merge request has no pipeline, which
   * would skip the check. So it is requested only once a head pipeline exists; GitLab creates it
   * shortly after the merge request, so it is looked for a few times.
   */
  async function autoMerge(): Promise<string> {
    const waits =
      "A merge request was opened. Auto-merge could not be requested, so it waits for review.";
    try {
      let pipeline = false;
      for (let i = 0; i < 5 && !pipeline; i++) {
        if (i > 0) await sleep(Math.min(1_000, Math.max(0, deadline.expiresAt - now())));
        const mr = await call("GET", `${project}/merge_requests/${iid}`);
        pipeline = field(mr.data, "head_pipeline") != null;
      }
      if (!pipeline) {
        return "A merge request was opened. It has no pipeline to merge on, so it waits for review.";
      }
      await call("PUT", `${project}/merge_requests/${iid}/merge`, {
        auto_merge: true,
        merge_when_pipeline_succeeds: true,
        squash: true,
      });
      return "A merge request was opened with merge-when-pipeline-succeeds requested; the same credential proposed it, so the check must be run by a reviewer.";
    } catch {
      // Auto-merge is a convenience: without it the merge request waits for review.
      return waits;
    }
  }
}
