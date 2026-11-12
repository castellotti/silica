// Configuration shapes after validation (defaults applied, durations in milliseconds).

/** One allowlist entry. A source is permitted only if both the store and the deployment allow it. */
export type AllowRule =
  | { kind: "git"; host: string; repo?: string; path?: string }
  | { kind: "http"; host: string; path?: string }
  | { kind: "file"; path: string };

export type WriteMode = "bot" | "local" | "recipe" | "disabled";
export type Attribution = "none" | "credit";
export type Confirm = "never" | "interactive";
export type Automerge = "derived-only" | "never";
export type Gate = "manual" | "reviewer" | "ci";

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
  };
  research: { inline: boolean };
}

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

export type GithubCredentials =
  | { tokenEnv: string }
  | { app: { idEnv: string; keyEnv: string; installationEnv: string } };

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
  };
  /** Deployment-wide upper bound on sources. Absent: only the store allowlists apply. */
  egress?: { allow: AllowRule[] };
  credentials: { github?: GithubCredentials };
  research: { adapter: "none" | "harness" | "chat" };
  deadlineMs: number;
}
