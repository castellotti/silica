// The `git` fetcher: one file at a ref of a remote repository, read through a local cache of bare,
// shallow, partial clones. Uses the `git` command without a shell. HTTPS remotes only.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import {
  type FetchCtx,
  type Fetched,
  type Fetcher,
  type FetchFailure,
  type Probed,
  parseGitRepo,
  type SourceRecipe,
} from "@silica/core";
import {
  type AddressPolicy,
  isPublicAddress,
  type ResolvedAddress,
  type Resolver,
  resolvePublic,
  systemResolver,
} from "./address.ts";
import {
  type AllowOptions,
  type Budget,
  budget,
  checkAllowed,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  decodeText,
  failure,
  mediaTypeOf,
  timedOut,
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

export interface GitFetcherOptions extends AllowOptions {
  /** Directory for the clone cache (under the deployment's state directory). */
  cacheDir: string;
  credentials?: readonly GitCredential[];
  /** Host name resolver. Default: the system resolver. */
  resolve?: Resolver;
  /** Which resolved addresses may be connected to. Default: public addresses only. */
  addressAllowed?: AddressPolicy;
  /** Extra trusted certificate authorities, as a PEM file path (`http.sslCAInfo`). */
  caFile?: string;
  /** Largest file returned, in bytes. Default 5 MiB. */
  maxBytes?: number;
  /** Longest one probe or fetch may take. Default 20 s. */
  timeoutMs?: number;
  /** Clock for deadlines, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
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
  time: Budget;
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
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(options: GitFetcherOptions) {
    this.#options = options;
  }

  async probe(src: SourceRecipe, ctx: FetchCtx): Promise<Probed | FetchFailure> {
    const target = this.#target(src);
    if ("ok" in target) return target;
    if (target.ref !== undefined && FULL_SHA.test(target.ref)) return { ok: true, rev: target.ref };
    return this.#session(target, ctx, async (s) => {
      const remote = await lsRemote(s);
      return remote.ok ? { ok: true, rev: remote.sha } : remote;
    });
  }

  async fetch(src: SourceRecipe, ctx: FetchCtx): Promise<Fetched | FetchFailure> {
    const target = this.#target(src);
    if ("ok" in target) return target;
    const cache = join(this.#options.cacheDir, `${sha256(target.url).slice(0, 32)}.git`);
    return this.#session(target, ctx, (s) => this.#serial(cache, () => this.#fetchIn(cache, s)));
  }

  async #fetchIn(cache: string, s: Session): Promise<Fetched | FetchFailure> {
    const ready = await this.#ensureCache(cache, s);
    if (ready) return ready;

    // The commit: a full id as given, or what the ref names on the remote now.
    let sha: string;
    let want: string;
    if (s.target.ref !== undefined && FULL_SHA.test(s.target.ref)) {
      sha = s.target.ref;
      want = sha;
    } else {
      const remote = await lsRemote(s);
      if (!remote.ok) return remote;
      sha = remote.sha;
      want = remote.name;
    }
    const have = await git(s, cache, ["cat-file", "-e", `${sha}^{commit}`]);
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
      if (fetched.code !== 0) return gitFailure(fetched, s);
      const resolved = await git(s, cache, [
        "rev-parse",
        "--verify",
        "refs/silica/fetched^{commit}",
      ]);
      if (resolved.code !== 0) return gitFailure(resolved, s);
      sha = resolved.stdout.toString("utf8").trim();
    }

    const listed = await git(s, cache, ["ls-tree", "-z", sha, "--", s.target.path]);
    if (listed.code !== 0) return gitFailure(listed, s);
    const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(listed.stdout.toString("utf8"));
    if (!entry) return failure("not-found", `no file ${s.target.path} at ${sha.slice(0, 12)}`);
    if (entry[2] !== "blob" || (entry[1] !== "100644" && entry[1] !== "100755")) {
      return failure("not-found", `${s.target.path} is not a regular file at ${sha.slice(0, 12)}`);
    }
    const max = this.#options.maxBytes ?? DEFAULT_MAX_BYTES;
    const blob = await git(s, cache, ["cat-file", "blob", entry[3] as string], max);
    if (blob.overflow) return failure("too-large", `the file is larger than ${max} bytes`);
    if (blob.code !== 0) return gitFailure(blob, s);
    const text = decodeText(blob.stdout);
    if (text === undefined) return failure("unsupported-media-type", "the file is not UTF-8 text");
    return { ok: true, rev: sha, text, mediaType: mediaTypeOf(s.target.path) };
  }

  /** Validates the recipe: kind, allowlists, an https remote, a plain ref and a relative path. */
  #target(src: SourceRecipe): Target | FetchFailure {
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
    if (path === "") return failure("not-found", "the path names no file");
    const port = repo.port ?? "443";
    const authority = repo.port === undefined ? repo.host : `${repo.host}:${repo.port}`;
    return {
      url: `https://${authority}/${repo.segments.join("/")}${/\.git\/?$/.test(src.repo) ? ".git" : ""}`,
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
    if (time.ms <= 0) return timedOut(time);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), time.ms);
    try {
      const resolved = await Promise.race([
        resolvePublic(
          target.host,
          this.#options.resolve ?? systemResolver,
          this.#options.addressAllowed ?? isPublicAddress,
        ),
        new Promise<undefined>((done) =>
          abort.signal.addEventListener("abort", () => done(undefined)),
        ),
      ]);
      if (resolved === undefined) return timedOut(time);
      if (!resolved.ok) return resolved;
      const askpass = await this.#askpass();
      const session: Session = {
        target,
        gitPath: this.#options.gitPath ?? "git",
        args: this.#configArgs(target, resolved.address, askpass),
        env: this.#env(target, askpass),
        signal: abort.signal,
        time,
      };
      const result = await work(session);
      return abort.signal.aborted ? timedOut(time) : result;
    } finally {
      clearTimeout(timer);
    }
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
      return init.code === 0 ? undefined : gitFailure(init, s);
    }
  }

  /** Runs operations on one cache repository one at a time. */
  async #serial<T>(cache: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(cache) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.catch(() => undefined);
    this.#queues.set(cache, tail);
    try {
      return await next;
    } finally {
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

/** Runs git with the session's configuration. Stdout beyond `maxStdout` bytes kills it. */
function git(s: Session, cwd: string, args: string[], maxStdout = 1024 * 1024): Promise<GitResult> {
  const { signal } = s;
  return new Promise((done) => {
    const child = spawn(s.gitPath, [...s.args, ...args], {
      cwd,
      env: s.env,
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
  if (listed.code !== 0) return gitFailure(listed, s);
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

function gitFailure(result: GitResult, s: Session): FetchFailure {
  if (s.signal.aborted) return timedOut(s.time);
  const message =
    result.stderr
      .split("\n")
      .map((l) => printable(l).trim())
      .find((l) => l !== "") ?? `git exited with ${result.code}`;
  const detail = message.length > 200 ? `${message.slice(0, 200)}…` : message;
  return /not found|couldn't find remote ref|no such ref|404/i.test(message)
    ? failure("not-found", detail)
    : failure("unreachable", detail);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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
