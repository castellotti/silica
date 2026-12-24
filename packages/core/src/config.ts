// Configuration shapes after validation (defaults applied, durations in milliseconds), and the
// allowed values of each enumerated setting (the types derive from them).

/** One allowlist entry. A source is permitted only if both the store and the deployment allow it. */
export type AllowRule =
  | { kind: "git"; host: string; repo?: string; path?: string }
  | { kind: "http"; host: string; path?: string }
  | { kind: "file"; path: string };

export const WRITE_MODES = ["bot", "local", "recipe", "disabled"] as const;
export const ATTRIBUTIONS = ["none", "credit"] as const;
export const CONFIRMS = ["never", "interactive"] as const;
export const AUTOMERGES = ["derived-only", "never"] as const;
export const GATES = ["manual", "reviewer", "ci"] as const;

export type WriteMode = (typeof WRITE_MODES)[number];
export type Attribution = (typeof ATTRIBUTIONS)[number];
export type Confirm = (typeof CONFIRMS)[number];
export type Automerge = (typeof AUTOMERGES)[number];
export type Gate = (typeof GATES)[number];

/** `.silica/config.yaml` in a store repository. */
export interface StoreConfig {
  format: "okf" | "obsidian";
  role: "store" | "directory";
  title?: string;
  sources: {
    allow: AllowRule[];
    /** Per source kind, in milliseconds. */
    maxAge: { file: number; git: number; http: number };
    allowRegexExtractor: boolean;
    allowAttestedSubmissions: boolean;
  };
  write: {
    /** Absent: the shell's default (bot on a server, local in Claude Code, Pi and the CLI). */
    mode?: WriteMode;
    attribution: Attribution;
    /** Absent: the shell's default (never on network MCP, interactive in Claude Code and Pi). */
    confirm?: Confirm;
    automerge: Automerge;
    gate: Gate;
    /** Add an entry to the store's `log.md` for every change Silica writes. */
    log: boolean;
  };
  research: { inline: boolean };
  /**
   * What a person may teach the store (attested submissions). Absent: an attested submission adds
   * to an existing concept only and must say when it ends.
   */
  teach?: {
    /** The concept-path folder new note concepts are created in. Absent: no new notes. */
    folder?: string;
    /** How many days an attestation lasts when the caller gives no end (1-366). */
    expiresDays?: number;
  };
  /**
   * Bundle-relative paths Silica never reads: markdown files at or under them are not concepts,
   * are not checked, and do not count when the bundle is compared with its git commit.
   */
  exclude: string[];
}

/** The longest an attestation may last, in days. */
export const MAX_ATTEST_DAYS = 366;

export interface StoreEntry {
  id: string;
  path?: string;
  remote?: string;
  branch?: string;
  /** Milliseconds between store refreshes. */
  refresh?: number;
}

export interface DirectoryEntry {
  remote: string;
  branch?: string;
  autoClone: boolean;
}

/** Who may read a listed store (C.14). */
export const AUDIENCES = ["public", "restricted"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** The store a directory concept describes (`x-silica.store`). Listing is not access. */
export interface StoreListing {
  id: string;
  remote: string;
  branch?: string;
  format: "okf" | "obsidian";
  audience: Audience;
  /** A short human-readable prerequisite, e.g. "none" or "a team-x account". */
  access: string;
}

/** The user registry (`registry.yaml`): the stores and directories one user has added. */
export interface RegistryFile {
  /** The default store (the `silica store use` pointer). */
  active?: string;
  stores: StoreEntry[];
  directories: DirectoryEntry[];
}

/** A project's `.silica.yaml`: the stores that project uses, by id. */
export interface ProjectFile {
  stores: string[];
}

export type GithubCredentials =
  | { tokenEnv: string }
  | { app: { idEnv: string; keyEnv: string; installationEnv: string } };

/**
 * The GitLab credential: a project, group or personal access token (scope `api`), named by
 * environment variable. `hosts` lists self-managed GitLab hosts beyond gitlab.com whose remotes
 * the writer may propose to.
 */
export interface GitlabCredentials {
  tokenEnv: string;
  hosts?: string[];
}

/**
 * How the `harness` research adapter runs an agent harness without a person at it. `claude-code`
 * is Claude Code's print mode (Silica builds its flags); `command` is any program that reads the
 * prompt on standard input and prints a JSON answer on standard output.
 */
export interface HarnessConfig {
  kind: "claude-code" | "command";
  /** The program and its fixed arguments. `claude-code` defaults to `["claude"]`. */
  command: string[];
  /** Upper bound on one run; a gap's own deadline can make it shorter. */
  timeoutMs: number;
  /** `claude-code` only: `--max-budget-usd`. */
  maxBudgetUsd?: number;
  /** `claude-code` only: `--max-turns`. */
  maxTurns?: number;
}

/**
 * How the `chat` research adapter talks to a model: Silica runs the tool-use loop itself against
 * a chat API, and offers the model only its own tools (`fetch_source`, and `web_search` when
 * `search` is set). The key is read from the environment variable named, never from the config.
 */
export interface ChatConfig {
  /** `anthropic`: the Messages API. `openai`: any OpenAI-compatible `/chat/completions` endpoint. */
  api: "anthropic" | "openai";
  model: string;
  /** Default: `https://api.anthropic.com` or `https://api.openai.com/v1`. */
  baseUrl?: string;
  /** Environment variable holding the API key. Required for `anthropic`. */
  apiKeyEnv?: string;
  /** Most model calls for one gap. */
  maxSteps: number;
  /** `max_tokens` of each model call. */
  maxTokens: number;
  /** Most tokens (input and output, all calls) one gap may use. */
  maxTotalTokens: number;
  /** Upper bound on one gap; its own deadline can make it shorter. */
  timeoutMs: number;
  /** A search endpoint for `web_search`: `GET url?q=...` answering `{results:[{title,url,snippet}]}`. */
  search?: { url: string; apiKeyEnv?: string };
}

/**
 * Silica as an OAuth 2.1 resource server. It validates tokens from `issuer` and never issues any.
 * Nothing secret is configured: the keys are fetched from the issuer.
 */
export interface OAuthConfig {
  /** The authorization server: the `iss` of its tokens. */
  issuer: string;
  /** This server's canonical URL (e.g. `https://silica.example.com/mcp`): the required `aud`. */
  resource: string;
  /** Where the issuer's keys are. Absent: found from the issuer's metadata. */
  jwksUri?: string;
  /** Scopes a token must carry. Absent: none required. */
  scopes: string[];
  /** The claim whose value labels the contributor (default `sub`). */
  labelClaim: string;
}

/** The writers an upstream repository can be proposed to with. */
export const UPSTREAM_WRITERS = ["local-git", "github", "gitlab"] as const;
export type UpstreamWriter = (typeof UPSTREAM_WRITERS)[number];

/**
 * A repository outside the stores that a person's attested fact may be proposed to (a service's own
 * README, say). Only listed repositories receive a proposal, with the deployment's credentials.
 */
export interface UpstreamRepo {
  /** The repository's https URL, compared exactly (host and path). */
  repo: string;
  writer: UpstreamWriter;
  /** `local-git` only: a clone of the repository (its root), whose `origin` is `repo`. */
  checkout?: string;
  /** The branch proposals target and are read from. Default: the repository's default branch. */
  base?: string;
}

/** `silica.config.yaml` for a deployment. */
export interface DeploymentConfig {
  stores: StoreEntry[];
  directories: DirectoryEntry[];
  state?: string;
  server: {
    bind: string;
    port: number;
    /** Bearer tokens are read from environment variables; the config holds only their names. */
    tokens: Array<{ label: string; env: string }>;
    /** Optional OAuth 2.1 resource-server mode: bearer JWTs from an external issuer. */
    oauth?: OAuthConfig;
  };
  /** Deployment-wide upper bound on sources. Absent: only the store allowlists apply. */
  egress?: { allow: AllowRule[] };
  credentials: { github?: GithubCredentials; gitlab?: GitlabCredentials };
  research: {
    adapter: "none" | "harness" | "chat";
    harness?: HarnessConfig;
    chat?: ChatConfig;
  };
  deadlineMs: number;
  /** Repositories a person's attested fact may be proposed to. Absent: no upstream proposals. */
  upstream?: { repos: UpstreamRepo[] };
}
