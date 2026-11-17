// The forge interface for GitLab merge requests (see forge.ts). One set of REST calls, two
// transports: the REST API with an access token, and the `glab api` command, which uses the
// person's own `glab` login. The `number` of a pull request is the merge request's `iid`.
//
// Endpoints (docs.gitlab.com/api, checked 2026-11), all under /projects/:id:
//   GET  /merge_requests/:iid, /merge_requests?state=opened      read
//   GET|POST|PUT /merge_requests/:iid/notes[/:id]                comments
//   POST /statuses/:sha                                          commit status
//   PUT  /merge_requests/:iid   (add_labels, remove_labels)      labels
//   POST /merge_requests/:iid/approve                            approve
//   PUT  /merge_requests/:iid/merge  (sha, squash)               merge

import { runGh } from "@silica/writers";
import { type ForgeClient, type PullRequest, STATUS_CONTEXT } from "./forge.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface Json {
  [key: string]: unknown;
}

/** One API call: the HTTP status (200 when the transport cannot tell) and the parsed body. */
type Transport = (
  method: string,
  path: string,
  body?: Json,
  accept?: readonly number[],
) => Promise<{ status: number; data: unknown }>;

export interface GitlabProjectRef {
  host: string;
  /** `group/subgroup/project` */
  path: string;
}

export interface GitlabRestOptions extends GitlabProjectRef {
  token: string;
  /** Default `https://<host>/api/v4`. */
  apiUrl?: string;
  fetch?: Fetch;
}

export interface GlabOptions extends GitlabProjectRef {
  /** The `glab` command. Default `glab`. */
  command?: string;
  /** A directory inside the repository. */
  cwd: string;
}

const seg = (s: string) => encodeURIComponent(s);

function restTransport(o: GitlabRestOptions): Transport {
  const api = o.apiUrl ?? `https://${o.host}/api/v4`;
  const send = o.fetch ?? fetch;
  return async (method, path, body, accept = []) => {
    const url = `${api}${path}`;
    const res = await send(url, {
      method,
      headers: {
        "private-token": o.token,
        accept: "application/json",
        "user-agent": "silica",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const data: unknown = await res.json().catch(() => undefined);
    if (!res.ok && !accept.includes(res.status)) {
      throw new Error(
        `${method} ${path.replace(/^\/projects\/[^/]+/, "")} failed (HTTP ${res.status})`,
      );
    }
    return { status: res.status, data };
  };
}

function glabTransport(o: GlabOptions): Transport {
  const command = o.command ?? "glab";
  return async (method, path, body) => {
    const args = ["api", path.replace(/^\//, ""), "--hostname", o.host, "-X", method];
    for (const [key, value] of Object.entries(body ?? {})) {
      // `-F` types booleans; `-f` passes text as it is (a report body has newlines and quotes).
      if (typeof value === "boolean") args.push("-F", `${key}=${value}`);
      else args.push("-f", `${key}=${String(value)}`);
    }
    const r = await runGh(command, args, { cwd: o.cwd, timeoutMs: 60_000 });
    if (!r.ok)
      throw new Error(
        `glab api ${method} ${path.split("?")[0]?.replace(/^\/projects\/[^/]+/, "")} failed: ${r.error}`,
      );
    let data: unknown;
    try {
      data = r.stdout === "" ? undefined : JSON.parse(r.stdout);
    } catch {
      data = undefined;
    }
    return { status: 200, data };
  };
}

const STATES: Record<"success" | "failure" | "pending", string> = {
  success: "success",
  failure: "failed",
  pending: "pending",
};

function forge(call: Transport, project: GitlabProjectRef): ForgeClient {
  const base = `/projects/${seg(project.path)}`;
  const mr = (j: Json): PullRequest => {
    const refs = (j.diff_refs ?? {}) as Json;
    const state = String(j.state);
    const text = (v: unknown, what: string): string => {
      if (typeof v !== "string" || v === "")
        throw new Error(`GitLab gave no ${what} for the merge request`);
      return v;
    };
    return {
      number: Number(j.iid),
      headRef: text(j.source_branch, "source branch"),
      headSha: text(j.sha ?? refs.head_sha, "head commit"),
      baseRef: text(j.target_branch, "target branch"),
      // The merge base: what the change is measured against.
      baseSha: text(refs.base_sha ?? refs.start_sha, "base commit"),
      state: state === "opened" ? "open" : state === "merged" ? "merged" : "closed",
      labels: Array.isArray(j.labels) ? (j.labels as unknown[]).map(String) : [],
      fromFork: j.source_project_id !== j.target_project_id,
    };
  };
  async function pages(path: string): Promise<Json[]> {
    const all: Json[] = [];
    const join = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= 10; page++) {
      const { data } = await call("GET", `${path}${join}per_page=100&page=${page}`);
      const batch = Array.isArray(data) ? (data as Json[]) : [];
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }
  const notes = async (iid: number) =>
    (await pages(`${base}/merge_requests/${iid}/notes`)).filter((n) => n.system !== true);
  const getMr = async (iid: number): Promise<Json> => {
    const { data } = await call("GET", `${base}/merge_requests/${iid}`);
    if (typeof data !== "object" || data === null) throw new Error("GitLab gave no merge request");
    return data as Json;
  };
  return {
    remote: `https://${project.host}/${project.path}.git`,
    async getPr(number) {
      return mr(await getMr(number));
    },
    async listOpen(prefix) {
      const out: PullRequest[] = [];
      for (const j of await pages(`${base}/merge_requests?state=opened`)) {
        if (!String(j.source_branch).startsWith(prefix)) continue;
        // A list entry may lack the diff references the base is read from.
        out.push(mr(j.diff_refs ? j : await getMr(Number(j.iid))));
      }
      return out;
    },
    async comment(number, marker, body) {
      const text = `${marker}\n${body}`;
      const mine = (await notes(number)).find((n) => String(n.body).startsWith(marker));
      if (mine)
        await call("PUT", `${base}/merge_requests/${number}/notes/${Number(mine.id)}`, {
          body: text,
        });
      else await call("POST", `${base}/merge_requests/${number}/notes`, { body: text });
    },
    async hasComment(number, marker) {
      return (await notes(number)).some((n) => String(n.body).startsWith(marker));
    },
    async status(sha, state, description) {
      await call("POST", `${base}/statuses/${seg(sha)}`, {
        state: STATES[state],
        name: STATUS_CONTEXT,
        description: description.slice(0, 140),
      });
    },
    async setLabel(number, label, family) {
      const have = (await getMr(number)).labels;
      const names = Array.isArray(have) ? have.map(String) : [];
      const remove = family.filter((other) => other !== label && names.includes(other));
      if (remove.length === 0 && names.includes(label)) return;
      await call("PUT", `${base}/merge_requests/${number}`, {
        ...(names.includes(label) ? {} : { add_labels: label }),
        ...(remove.length > 0 ? { remove_labels: remove.join(",") } : {}),
      });
    },
    async approve(number, _body) {
      // GitLab approvals carry no text; the report is the comment.
      await call("POST", `${base}/merge_requests/${number}/approve`);
    },
    async merge(number, sha) {
      try {
        const r = await call(
          "PUT",
          `${base}/merge_requests/${number}/merge`,
          { sha, squash: true },
          [403, 405, 406, 409, 422],
        );
        if (r.status === 200) return { ok: true };
        const message = String((r.data as Json | undefined)?.message ?? `HTTP ${r.status}`);
        return { ok: false, reason: message };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  };
}

/** The GitLab REST API with an access token. */
export function gitlabRestForge(o: GitlabRestOptions): ForgeClient {
  return forge(restTransport(o), o);
}

/** The `glab` command, with the person's own login. */
export function glabForge(o: GlabOptions): ForgeClient {
  return forge(glabTransport(o), o);
}
