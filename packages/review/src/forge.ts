// What the review runners need from a forge: read a pull request, publish a report on it, merge.
// Two implementations: the GitHub REST API with a token, and the `gh` command.

import { runGh } from "@castellotti/writers";

export interface PullRequest {
  number: number;
  /** `silica/...` for the branches Silica proposes. */
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  state: "open" | "closed" | "merged";
  labels: string[];
  /** The branch is in another repository; such a change is never reviewed or merged by a runner. */
  fromFork?: boolean;
}

export interface ForgeClient {
  /** The clone address of the repository, for fetching the revisions. */
  remote: string;
  getPr(number: number): Promise<PullRequest>;
  /** Open pull requests whose branch starts with `prefix`. */
  listOpen(prefix: string): Promise<PullRequest[]>;
  /** Posts a comment, or updates the one that starts with `marker`. */
  comment(number: number, marker: string, body: string): Promise<void>;
  /** Whether a comment starting with `marker` exists. */
  hasComment(number: number, marker: string): Promise<boolean>;
  status(sha: string, state: "success" | "failure" | "pending", description: string): Promise<void>;
  /** Makes the PR carry exactly one of `labels` out of `family`. */
  setLabel(number: number, label: string, family: readonly string[]): Promise<void>;
  approve(number: number, body: string): Promise<void>;
  merge(number: number, sha: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export const STATUS_CONTEXT = "silica/verify-pr";
export const LABELS = ["silica:auto", "silica:needs-human"] as const;

// --- REST ---------------------------------------------------------------------------------------

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RestOptions {
  owner: string;
  name: string;
  token: string;
  apiUrl?: string;
  fetch?: Fetch;
}

interface Json {
  [key: string]: unknown;
}

const seg = (s: string) => encodeURIComponent(s);

export function restForge(o: RestOptions): ForgeClient {
  const api = o.apiUrl ?? "https://api.github.com";
  const send = o.fetch ?? fetch;
  const repo = `${api}/repos/${seg(o.owner)}/${seg(o.name)}`;
  async function call(
    method: string,
    url: string,
    body?: unknown,
    accept: number[] = [],
  ): Promise<{ status: number; data: unknown }> {
    const res = await send(url, {
      method,
      headers: {
        authorization: `Bearer ${o.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "silica",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const data: unknown = await res.json().catch(() => undefined);
    if (!res.ok && !accept.includes(res.status)) {
      throw new Error(
        `${method} ${new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "")} failed (HTTP ${res.status})`,
      );
    }
    return { status: res.status, data };
  }
  const pr = (j: Json): PullRequest => {
    const head = (j.head ?? {}) as Json;
    const base = (j.base ?? {}) as Json;
    const labels = Array.isArray(j.labels) ? (j.labels as Json[]).map((l) => String(l.name)) : [];
    return {
      number: Number(j.number),
      headRef: String(head.ref),
      headSha: String(head.sha),
      baseRef: String(base.ref),
      baseSha: String(base.sha),
      state: j.merged_at ? "merged" : j.state === "open" ? "open" : "closed",
      labels,
      fromFork:
        head.repo == null || (head.repo as Json).full_name !== (base.repo as Json)?.full_name,
    };
  };
  async function comments(number: number): Promise<Json[]> {
    const all: Json[] = [];
    for (let page = 1; page <= 10; page++) {
      const { data } = await call(
        "GET",
        `${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      );
      const batch = Array.isArray(data) ? (data as Json[]) : [];
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }
  return {
    remote: `https://github.com/${o.owner}/${o.name}.git`,
    async getPr(number) {
      return pr((await call("GET", `${repo}/pulls/${number}`)).data as Json);
    },
    async listOpen(prefix) {
      const all: Json[] = [];
      for (let page = 1; page <= 10; page++) {
        const { data } = await call("GET", `${repo}/pulls?state=open&per_page=100&page=${page}`);
        const batch = Array.isArray(data) ? (data as Json[]) : [];
        all.push(...batch);
        if (batch.length < 100) break;
      }
      return all.map(pr).filter((p) => p.headRef.startsWith(prefix));
    },
    async comment(number, marker, body) {
      const text = `${marker}\n${body}`;
      const mine = (await comments(number)).find((c) => String(c.body).startsWith(marker));
      if (mine) await call("PATCH", `${repo}/issues/comments/${Number(mine.id)}`, { body: text });
      else await call("POST", `${repo}/issues/${number}/comments`, { body: text });
    },
    async hasComment(number, marker) {
      return (await comments(number)).some((c) => String(c.body).startsWith(marker));
    },
    async status(sha, state, description) {
      await call("POST", `${repo}/statuses/${seg(sha)}`, {
        state,
        context: STATUS_CONTEXT,
        description: description.slice(0, 140),
      });
    },
    async setLabel(number, label, family) {
      const { data } = await call("GET", `${repo}/issues/${number}/labels`);
      const have = (Array.isArray(data) ? (data as Json[]) : []).map((l) => String(l.name));
      for (const other of family) {
        if (other !== label && have.includes(other)) {
          await call("DELETE", `${repo}/issues/${number}/labels/${seg(other)}`, undefined, [404]);
        }
      }
      if (!have.includes(label))
        await call("POST", `${repo}/issues/${number}/labels`, { labels: [label] });
    },
    async approve(number, body) {
      await call("POST", `${repo}/pulls/${number}/reviews`, { event: "APPROVE", body });
    },
    async merge(number, sha) {
      const r = await call(
        "PUT",
        `${repo}/pulls/${number}/merge`,
        { sha, merge_method: "squash" },
        [403, 405, 409, 422],
      );
      if (r.status === 200) return { ok: true };
      const message = String((r.data as Json | undefined)?.message ?? `HTTP ${r.status}`);
      return { ok: false, reason: message };
    },
  };
}

// --- gh -----------------------------------------------------------------------------------------

export interface GhOptions {
  /** The `gh` command. Default `gh`. */
  path?: string;
  /** A directory inside the repository. */
  cwd: string;
  /** Clone address of the repository. */
  remote: string;
}

export function ghForge(o: GhOptions): ForgeClient {
  const path = o.path ?? "gh";
  async function gh(args: string[]): Promise<string> {
    const r = await runGh(path, args, { cwd: o.cwd, timeoutMs: 60_000 });
    if (!r.ok) throw new Error(`gh ${args[0]} ${args[1] ?? ""} failed: ${r.error}`);
    return r.stdout;
  }
  const fields = "number,headRefName,headRefOid,baseRefName,state,labels,isCrossRepository";
  const pr = (j: Json, baseSha: string): PullRequest => ({
    number: Number(j.number),
    headRef: String(j.headRefName),
    headSha: String(j.headRefOid),
    baseRef: String(j.baseRefName),
    baseSha,
    state: j.state === "MERGED" ? "merged" : j.state === "OPEN" ? "open" : "closed",
    labels: Array.isArray(j.labels) ? (j.labels as Json[]).map((l) => String(l.name)) : [],
    fromFork: j.isCrossRepository !== false,
  });
  async function baseShaOf(ref: string): Promise<string> {
    const out = await gh(["api", `repos/{owner}/{repo}/commits/${seg(ref)}`, "--jq", ".sha"]);
    return out;
  }
  return {
    remote: o.remote,
    async getPr(number) {
      const j = JSON.parse(await gh(["pr", "view", String(number), "--json", fields])) as Json;
      return pr(j, await baseShaOf(String(j.baseRefName)));
    },
    async listOpen(prefix) {
      const list = JSON.parse(
        await gh(["pr", "list", "--state", "open", "--limit", "1000", "--json", fields]),
      ) as Json[];
      const out: PullRequest[] = [];
      for (const j of list) {
        if (String(j.headRefName).startsWith(prefix))
          out.push(pr(j, await baseShaOf(String(j.baseRefName))));
      }
      return out;
    },
    async comment(number, marker, body) {
      const text = `${marker}\n${body}`;
      const found = await gh([
        "pr",
        "view",
        String(number),
        "--json",
        "comments",
        "--jq",
        `[.comments[] | select(.body | startswith(${JSON.stringify(marker)}))] | length`,
      ]);
      if (Number(found) > 0)
        await gh(["pr", "comment", String(number), "--edit-last", "--body", text]);
      else await gh(["pr", "comment", String(number), "--body", text]);
    },
    async hasComment(number, marker) {
      const n = await gh([
        "pr",
        "view",
        String(number),
        "--json",
        "comments",
        "--jq",
        `[.comments[] | select(.body | startswith(${JSON.stringify(marker)}))] | length`,
      ]);
      return Number(n) > 0;
    },
    async status(sha, state, description) {
      await gh([
        "api",
        "-X",
        "POST",
        `repos/{owner}/{repo}/statuses/${seg(sha)}`,
        "-f",
        `state=${state}`,
        "-f",
        `context=${STATUS_CONTEXT}`,
        "-f",
        `description=${description.slice(0, 140)}`,
      ]);
    },
    async setLabel(number, label, family) {
      for (const other of family) {
        if (other !== label)
          await gh(["pr", "edit", String(number), "--remove-label", other]).catch(() => undefined);
      }
      await gh(["pr", "edit", String(number), "--add-label", label]);
    },
    async approve(number, body) {
      await gh(["pr", "review", String(number), "--approve", "--body", body]);
    },
    async merge(number, sha) {
      try {
        await gh(["pr", "merge", String(number), "--squash", "--match-head-commit", sha]);
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  };
}
