// The `git` fetcher: one file at a ref of a remote repository, read through a local cache of bare,
// shallow, partial clones. Uses the `git` command without a shell. HTTPS remotes only.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import {
  type FetchCtx,
  type Fetched,
  type Fetcher,
  type FetchFailure,
  type Listed,
  type Probed,
  parseGitRepo,
  type SourceRecipe,
} from "@castellotti/core";
import { type AddressOptions, type ResolvedAddress, resolvePublic } from "./address.ts";
import {
  type AllowOptions,
  budget,
  checkAllowed,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  decodeText,
  failure,
  MAX_LISTED,
  mediaTypeOf,
  timedOut,
  withinBudget,
} from "./common.ts";

/** A credential for one host, read from an environment variable when a request needs it. */
export interface GitCredential {
  /** `host` or `host:port`, compared exactly with the remote's host. */
  host: string;
  /** Name of the environment variable holding the token or password. */
  env: string;
  /** User name sent with it. Default `x-access-token`. */
  username?: string;
}

export interface GitFetcherOptions extends AllowOptions, AddressOptions {
  /** Directory for the clone cache (under the deployment's state directory). */
  cacheDir: string;
  credentials?: readonly GitCredential[];
  /** Extra trusted certificate authorities, as a PEM file path (`http.sslCAInfo`). */
  caFile?: string;
  /** Largest file returned, in bytes. Default 5 MiB. */
  maxBytes?: number;
  /** Longest one probe or fetch may take. Default 20 s. */
  timeoutMs?: number;
  /** Clock for deadlines, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
  /**
   * Most pack files a cache repository may hold before it is deleted and started again (each fetch
   * adds packs, and superseded commits are never needed again). Default 64.
   */
  maxCachePacks?: number;
  /** The git executable. Default `git` on the PATH. */
  gitPath?: string;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A conservative ref name: no option-like start, no `..`, `//`, `@{`, `^`, `~`, `:` or spaces. */
const REF_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)[A-Za-z0-9._/@+-]{1,255}$/;
const DEFAULT_USERNAME = "x-access-token";

/** The askpass helper: prints the user name or the token git asks for, from the environment. */
const ASKPASS = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "$SILICA_GIT_USERNAME" ;;
  *) printf '%s\\n' "$SILICA_GIT_TOKEN" ;;
esac
`;

interface Target {
  url: string;
  /** The repository's identity: host, port and path segments without `.git`. Names its cache. */
  key: string;
  host: string;
  port: string;
  /** `host` or `host:port`, as in allow rules and credentials. */
  authority: string;
  ref: string | undefined;
  path: string;
}

interface Session {
  target: Target;
  gitPath: string;
  args: string[];
  env: Record<string, string>;
  signal: AbortSignal;
}

/**
 * Reads a file at a ref of an HTTPS git remote. Before any network command the remote must pass
 * both allowlists and every address of its host must pass the address policy; git then connects
 * to that checked address (`http.curloptResolve`), follows no redirects, uses no user or system
 * git configuration, and gets credentials only through an askpass helper, only for the host they
 * are configured for. The revision is the commit id the ref resolves to.
 */
export class GitFetcher implements Fetcher {
  readonly kind = "git" as const;
  readonly #options: GitFetcherOptions;
  /** Per cache repository: the tail of the queue of operations on it. */
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: GitFetcherOptions) {
    this.#options = options;
  }

  async probe(src: SourceRecipe, ctx: FetchCtx): Promise<Probed | FetchFailure> {
    const target = this.#target(src);
    if ("ok" in target) return target;
    const pinned = pinnedCommit(target);
    if (pinned !== undefined) return { ok: true, rev: pinned };
    return this.#session(target, ctx, async (s) => {
      const remote = await lsRemote(s);
      return remote.ok ? { ok: true, rev: remote.sha } : remote;
    });
  }

  async fetch(src: SourceRecipe, ctx: FetchCtx): Promise<Fetched | FetchFailure> {
    const target = this.#target(src);
    if ("ok" in target) return target;
    const cache = this.#cacheOf(target);
    // The fetcher's own time limit starts once it is this operation's turn; the caller's deadline
    // applies to the wait as well.
    return this.#serial(cache, ctx, () =>
      this.#session(target, ctx, (s) => this.#fetchIn(cache, s)),
    );
  }

  /** Makes the commit the ref names available in the cache, and returns its id. */
  async #commitIn(cache: string, s: Session): Promise<{ ok: true; sha: string } | FetchFailure> {
    if ((await packCount(cache)) > (this.#options.maxCachePacks ?? 64)) {
      await rm(cache, { recursive: true, force: true });
    }
    const ready = await this.#ensureCache(cache, s);
    if (ready) return ready;

    // The commit: a full id as given, or what the ref names on the remote now.
    const pinned = pinnedCommit(s.target);
    const remote =
      pinned !== undefined ? { ok: true as const, sha: pinned, name: pinned } : await lsRemote(s);
    if (!remote.ok) return remote;
    let sha = remote.sha;
    const want = remote.name;
    // Without lazy fetching: in a partial clone, asking for a missing commit would otherwise
    // download it with its whole history back to the shallow boundary.
    const have = await git(s, cache, ["cat-file", "-e", `${sha}^{commit}`], { lazy: false });
    if (have.code !== 0) {
      const fetched = await git(s, cache, [
        "fetch",
        "--quiet",
        "--depth=1",
        "--filter=blob:none",
        "--no-tags",
        "--no-write-fetch-head",
        s.target.url,
        `+${want}:refs/silica/fetched`,
      ]);
      if (fetched.code !== 0) return gitFailure(fetched);
      const resolved = await git(s, cache, [
        "rev-parse",
        "--verify",
        "refs/silica/fetched^{commit}",
      ]);
      if (resolved.code !== 0) return gitFailure(resolved);
      sha = resolved.stdout.toString("utf8").trim();
    }
    return { ok: true, sha };
  }

  async list(src: SourceRecipe, ctx: FetchCtx): Promise<Listed | FetchFailure> {
    const target = this.#target(src, true);
    if ("ok" in target) return target;
    const cache = this.#cacheOf(target);
    return this.#serial(cache, ctx, () =>
      this.#session(target, ctx, (s) => this.#listIn(cache, s)),
    );
  }

  async #listIn(cache: string, s: Session): Promise<Listed | FetchFailure> {
    const commit = await this.#commitIn(cache, s);
    if (!commit.ok) return commit;
    const dir = s.target.path;
    // Trees only: the file names come from the commit's trees, no blob is fetched.
    const tree = await git(
      s,
      cache,
      ["ls-tree", "-r", "-z", commit.sha, ...(dir === "" ? [] : ["--", `${dir}/`])],
      { lazy: false, maxStdout: 8 * 1024 * 1024 },
    );
    if (tree.overflow) return failure("too-large", "the repository lists too many files");
    if (tree.code !== 0) return gitFailure(tree);
    const prefix = dir === "" ? "" : `${dir}/`;
    const paths: string[] = [];
    for (const entry of tree.stdout.toString("utf8").split("\0")) {
      const m = /^(\d+) (\w+) [0-9a-f]+\t(.*)$/s.exec(entry);
      if (m === null) continue;
      if (m[2] !== "blob" || (m[1] !== "100644" && m[1] !== "100755")) continue;
      const path = m[3] as string;
      if (path.startsWith(prefix)) paths.push(path.slice(prefix.length));
    }
    paths.sort();
    return {
      ok: true,
      rev: commit.sha,
      paths: paths.slice(0, MAX_LISTED),
      truncated: paths.length > MAX_LISTED,
    };
  }

  #cacheOf(target: Target): string {
    const name = createHash("sha256").update(target.key).digest("hex").slice(0, 32);
    return join(this.#options.cacheDir, `${name}.git`);
  }

  async #fetchIn(cache: string, s: Session): Promise<Fetched | FetchFailure> {
    const commit = await this.#commitIn(cache, s);
    if (!commit.ok) return commit;
    const sha = commit.sha;

    const listed = await git(s, cache, ["ls-tree", "-z", sha, "--", s.target.path], {
      lazy: false,
    });
    if (listed.code !== 0) return gitFailure(listed);
    const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(listed.stdout.toString("utf8"));
    if (!entry) return failure("not-found", `no file ${s.target.path} at ${sha.slice(0, 12)}`);
    if (entry[2] !== "blob" || (entry[1] !== "100644" && entry[1] !== "100755")) {
      return failure("not-found", `${s.target.path} is not a regular file at ${sha.slice(0, 12)}`);
    }
    const max = this.#options.maxBytes ?? DEFAULT_MAX_BYTES;
    // The one blob is fetched lazily from the remote here.
    const blob = await git(s, cache, ["cat-file", "blob", entry[3] as string], { maxStdout: max });
    if (blob.overflow) return failure("too-large", `the file is larger than ${max} bytes`);
    if (blob.code !== 0) return gitFailure(blob);
    const text = decodeText(blob.stdout);
    if (text === undefined) return failure("unsupported-media-type", "the file is not UTF-8 text");
    return { ok: true, rev: sha, text, mediaType: mediaTypeOf(s.target.path) };
  }

  /** Validates the recipe: kind, allowlists, an https remote, a plain ref and a relative path. */
  #target(src: SourceRecipe, directory = false): Target | FetchFailure {
    if (src.kind !== "git") return failure("not-allowed", `not a git source: ${src.kind}`);
    const refused = checkAllowed(src, this.#options);
    if (refused) return refused;
    const repo = parseGitRepo(src.repo);
    if (!repo || !/^https:\/\//i.test(src.repo)) {
      return failure("not-allowed", "only https git remotes are supported");
    }
    if (src.ref !== undefined && !REF_NAME.test(src.ref)) {
      return failure("not-allowed", "the ref is not a plain branch, tag or commit name");
    }
    const path = src.path
      .split("/")
      .filter((s) => s !== "" && s !== ".")
      .join("/");
    if (path === "" && !directory) return failure("not-found", "the path names no file");
    const port = repo.port ?? "443";
    const authority = repo.port === undefined ? repo.host : `${repo.host}:${repo.port}`;
    return {
      url: `https://${authority}/${repo.segments.join("/")}${/\.git\/?$/.test(src.repo) ? ".git" : ""}`,
      key: `${repo.host}:${port}/${repo.segments.join("/")}`,
      host: repo.host,
      port,
      authority,
      ref: src.ref,
      path,
    };
  }

  /** Resolves and checks the host, then runs `work` with git arguments pinned to that address. */
  async #session<T>(
    target: Target,
    ctx: FetchCtx,
    work: (s: Session) => Promise<T | FetchFailure>,
  ): Promise<T | FetchFailure> {
    const time = budget(
      ctx,
      this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      this.#options.now ?? Date.now,
    );
    return withinBudget(time, async (signal) => {
      const resolved = await resolvePublic(target.host, this.#options);
      if (!resolved.ok) return resolved;
      // Out of time: `withinBudget` reports it; this only keeps any process from starting.
      if (signal.aborted) return timedOut(time);
      const askpass = await this.#askpass();
      return work({
        target,
        gitPath: this.#options.gitPath ?? "git",
        args: this.#configArgs(target, resolved.address, askpass),
        env: this.#env(target, askpass),
        signal,
      });
    });
  }

  #configArgs(target: Target, address: ResolvedAddress, askpass: string): string[] {
    const ip = address.family === 6 ? `[${address.address}]` : address.address;
    const config = [
      `http.curloptResolve=${target.host}:${target.port}:${ip}`,
      "http.followRedirects=false",
      "http.proxy=",
      "protocol.allow=never",
      "protocol.https.allow=always",
      "credential.helper=",
      `core.askPass=${askpass}`,
      "core.fsmonitor=false",
      `core.hooksPath=${devNull}`,
      "gc.auto=0",
      "maintenance.auto=false",
      ...(this.#options.caFile !== undefined ? [`http.sslCAInfo=${this.#options.caFile}`] : []),
    ];
    return config.flatMap((c) => ["-c", c]);
  }

  /**
   * A minimal environment: no inherited git, proxy or credential variables, no user or system git
   * configuration, no terminal prompts. The token is present only for its configured host.
   */
  #env(target: Target, askpass: string): Record<string, string> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: this.#options.cacheDir,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: askpass,
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    for (const name of ["SYSTEMROOT", "SystemRoot", "TMPDIR", "TEMP", "TMP"]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const credential = this.#options.credentials?.find((c) => c.host === target.authority);
    const token = credential && process.env[credential.env];
    if (credential && token) {
      env.SILICA_GIT_USERNAME = credential.username ?? DEFAULT_USERNAME;
      env.SILICA_GIT_TOKEN = token;
    }
    return env;
  }

  /** Writes the askpass helper into the cache directory (once) and returns its path. */
  async #askpass(): Promise<string> {
    const path = join(this.#options.cacheDir, "askpass.sh");
    try {
      await access(path);
    } catch {
      await mkdir(this.#options.cacheDir, { recursive: true, mode: 0o700 });
      await writeFile(path, ASKPASS, { mode: 0o700 });
      await chmod(path, 0o700);
    }
    return path;
  }

  async #ensureCache(cache: string, s: Session): Promise<FetchFailure | undefined> {
    try {
      await access(join(cache, "HEAD"));
      return undefined;
    } catch {
      await mkdir(this.#options.cacheDir, { recursive: true, mode: 0o700 });
      const init = await git(s, this.#options.cacheDir, ["init", "--quiet", "--bare", cache]);
      return init.code === 0 ? undefined : gitFailure(init);
    }
  }

  /**
   * Runs operations on one cache repository one at a time. Waiting for a turn counts against the
   * caller's deadline only; an operation that gives up waiting never runs.
   */
  async #serial<T>(
    cache: string,
    ctx: FetchCtx,
    work: () => Promise<T | FetchFailure>,
  ): Promise<T | FetchFailure> {
    const previous = this.#queues.get(cache) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>((done) => {
      release = done;
    });
    const tail = previous.then(() => mine);
    this.#queues.set(cache, tail);
    try {
      const wait = budget(ctx, Number.POSITIVE_INFINITY, this.#options.now ?? Date.now);
      const turn = await withinBudget(wait, async () => {
        await previous;
        return true as const;
      });
      return turn === true ? await work() : turn;
    } finally {
      release();
      if (this.#queues.get(cache) === tail) this.#queues.delete(cache);
    }
  }
}

interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  overflow: boolean;
}

/**
 * Runs git with the session's configuration. Stdout beyond `maxStdout` bytes (default 1 MiB) kills
 * it. With `lazy: false`, git may not fetch missing objects from the remote.
 */
function git(
  s: Session,
  cwd: string,
  args: string[],
  options: { maxStdout?: number; lazy?: boolean } = {},
): Promise<GitResult> {
  const { signal } = s;
  const maxStdout = options.maxStdout ?? 1024 * 1024;
  return new Promise((done) => {
    const child = spawn(s.gitPath, [...s.args, ...args], {
      cwd,
      env: options.lazy === false ? { ...s.env, GIT_NO_LAZY_FETCH: "1" } : s.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    const out: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxStdout) {
        overflow = true;
        child.kill("SIGKILL");
      } else {
        out.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      if (!signal.aborted) stderr += e.message;
    });
    child.on("close", (code) => done({ code, stdout: Buffer.concat(out), stderr, overflow }));
  });
}

/** Resolves the target's ref on the remote: `HEAD`, a full ref name, or a branch before a tag. */
async function lsRemote(
  s: Session,
): Promise<{ ok: true; sha: string; name: string } | FetchFailure> {
  const ref = s.target.ref;
  const candidates =
    ref === undefined
      ? ["HEAD"]
      : ref.startsWith("refs/")
        ? [ref]
        : [`refs/heads/${ref}`, `refs/tags/${ref}`];
  const patterns = candidates.flatMap((name) => [name, `${name}^{}`]);
  const listed = await git(s, devNullDir(), ["ls-remote", s.target.url, ...patterns]);
  if (listed.code !== 0) return gitFailure(listed);
  const refs = new Map<string, string>();
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    const [sha, name] = line.split("\t");
    if (sha !== undefined && name !== undefined && FULL_SHA.test(sha)) refs.set(name, sha);
  }
  for (const name of candidates) {
    // An annotated tag is listed twice; the `^{}` line is the commit it points to.
    const sha = refs.get(`${name}^{}`) ?? refs.get(name);
    if (sha !== undefined) return { ok: true, sha, name };
  }
  return failure("not-found", `the remote has no ref ${ref ?? "HEAD"}`);
}

/** `ls-remote` needs no repository; run it from a directory that is certainly not one. */
function devNullDir(): string {
  return process.platform === "win32" ? (process.env.TEMP ?? ".") : "/";
}

function gitFailure(result: GitResult): FetchFailure {
  // A command killed by the time limit fails too, but `withinBudget` reports the timeout instead.
  return classifyGitError(result.stderr, result.code);
}

/** The commit a full-id ref names, known without asking the remote. */
function pinnedCommit(target: Target): string | undefined {
  return target.ref !== undefined && FULL_SHA.test(target.ref) ? target.ref : undefined;
}

/**
 * git messages that mean the repository, ref or object does not exist. Anything else (network,
 * authentication, server errors) is `unreachable`, which the verifier does not cache.
 */
const NOT_FOUND_MESSAGES = [
  /^fatal: couldn't find remote ref /,
  /^(?:fatal|remote): [Rr]epository '[^']*' not found$/,
  /^fatal: unable to access '[^']*': The requested URL returned error: 404$/,
  /^fatal: remote error: upload-pack: not our ref [0-9a-f]+$/,
];

/** A failure from git's stderr: `not-found` only for the specific messages above. */
export function classifyGitError(stderr: string, code: number | null = 1): FetchFailure {
  const lines = stderr
    .split("\n")
    .map((l) => printable(l).trim())
    .filter((l) => l !== "");
  const message = lines[0] ?? `git exited with ${code}`;
  const detail = message.length > 200 ? `${message.slice(0, 200)}…` : message;
  return lines.some((l) => NOT_FOUND_MESSAGES.some((m) => m.test(l)))
    ? failure("not-found", detail)
    : failure("unreachable", detail);
}

/** Pack files in a cache repository (0 if it does not exist yet). */
async function packCount(cache: string): Promise<number> {
  try {
    return (await readdir(join(cache, "objects", "pack"))).filter((f) => f.endsWith(".pack"))
      .length;
  } catch {
    return 0;
  }
}

/** The text without control characters, so a remote's message cannot inject terminal escapes. */
function printable(text: string): string {
  let out = "";
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0)) out += c;
  }
  return out;
}
