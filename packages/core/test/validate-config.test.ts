import { parseDuration, validateDeploymentConfig, validateStoreConfig } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { expectError } from "./helpers.ts";

describe("durations", () => {
  it.each([
    ["0s", 0],
    ["250ms", 250],
    ["30s", 30_000],
    ["5m", 300_000],
    ["1h", 3_600_000],
    ["2d", 172_800_000],
  ])("parses %s", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(["", "5", "5 m", "-1s", "1.5m", "1w", "m5"])("rejects %j", (text) => {
    expect(parseDuration(text)).toBeUndefined();
  });
});

describe("store config", () => {
  const defaults = {
    format: "okf",
    role: "store",
    sources: {
      allow: [],
      maxAge: { file: 0, git: 300_000, http: 900_000 },
      allowRegexExtractor: false,
      allowAttestedSubmissions: false,
    },
    write: { attribution: "none", automerge: "derived-only", gate: "manual", log: false },
    research: { inline: true },
    exclude: [],
  };

  it("applies privacy-preserving defaults to an empty file", () => {
    expect(validateStoreConfig(null)).toEqual({ ok: true, value: defaults, warnings: [] });
    expect(validateStoreConfig({})).toEqual({ ok: true, value: defaults, warnings: [] });
  });

  it("reads the documented example", () => {
    const result = validateStoreConfig({
      format: "okf",
      role: "store",
      title: "Example knowledge store",
      sources: {
        allow: [
          { kind: "git", host: "github.com", repo: "example-org/*" },
          { kind: "http", host: "docs.example.com" },
        ],
        maxAge: { file: "0s", git: "5m", http: "15m" },
        allowRegexExtractor: false,
        allowAttestedSubmissions: false,
      },
      write: {
        mode: "bot",
        attribution: "none",
        confirm: "never",
        automerge: "derived-only",
        gate: "manual",
        log: true,
      },
      research: { inline: true },
      exclude: ["tools"],
    });
    expect(result).toEqual({
      ok: true,
      warnings: [],
      value: {
        ...defaults,
        exclude: ["tools"],
        title: "Example knowledge store",
        sources: {
          ...defaults.sources,
          allow: [
            { kind: "git", host: "github.com", repo: "example-org/*" },
            { kind: "http", host: "docs.example.com" },
          ],
        },
        write: { ...defaults.write, mode: "bot", confirm: "never", log: true },
      },
    });
  });

  describe("exclude", () => {
    it.each([
      [["tools"], ["tools"]],
      [["tools/"], ["tools"]],
      [
        ["a/b", "drafts/old"],
        ["a/b", "drafts/old"],
      ],
      [[], []],
    ])("accepts %j", (exclude, expected) => {
      const result = validateStoreConfig({ exclude });
      expect(result.ok && result.value.exclude).toEqual(expected);
    });

    it.each([
      ["/tools", "must be relative"],
      ["C:/tools", "must be relative"],
      ["../tools", "must not contain '..'"],
      ["a/../b", "must not contain '..'"],
      ["a\\b", "must use '/'"],
      ["a//b", "must not be empty"],
      ["", "must not be empty"],
      ["/", "must be relative"],
      [".silica", "starting with '.'"],
      [".silica/config.yaml", "starting with '.'"],
      ["a/.hidden", "starting with '.'"],
      [".", "starting with '.'"],
    ])("rejects %j", (entry, text) => {
      expectError(validateStoreConfig({ exclude: [entry] }), "exclude[0]", text);
    });

    it.each([["tools"], [{ a: 1 }], [[1]]])(
      "rejects a value that is not a list of strings: %j",
      (v) => {
        expect(validateStoreConfig({ exclude: v }).ok).toBe(false);
      },
    );
  });

  describe("teach", () => {
    it("is absent by default and read when given", () => {
      const none = validateStoreConfig({});
      expect(none.ok && none.value).not.toHaveProperty("teach");
      const r = validateStoreConfig({ teach: { folder: "team/notes/", expiresDays: 180 } });
      expect(r.ok && r.value.teach).toEqual({ folder: "team/notes", expiresDays: 180 });
      const days = validateStoreConfig({ teach: { expiresDays: 366 } });
      expect(days.ok && days.value.teach).toEqual({ expiresDays: 366 });
    });

    it.each([
      [{ teach: { folder: "notes", days: 3 } }, "teach.days", "unknown key"],
      [{ teach: { expiresDays: 0 } }, "teach.expiresDays", ""],
      [{ teach: { expiresDays: 367 } }, "teach.expiresDays", ""],
      [{ teach: { expiresDays: 1.5 } }, "teach.expiresDays", ""],
      [{ teach: { folder: "../notes" } }, "teach.folder", "not a concept path"],
      [{ teach: { folder: "/notes" } }, "teach.folder", "not a concept path"],
      [{ teach: { folder: ".notes" } }, "teach.folder", "starting with '.'"],
      [{ teach: { folder: "" } }, "teach.folder", "must not be empty"],
      [{ teach: { folder: "drafts/notes" }, exclude: ["drafts"] }, "teach.folder", "excluded"],
      [{ teach: "notes" }, "teach", ""],
    ])("rejects %j", (value, path, text) => {
      expectError(validateStoreConfig(value), path, text);
    });
  });

  it("accepts a directory store", () => {
    const result = validateStoreConfig({ role: "directory" });
    expect(result.ok && result.value.role).toBe("directory");
  });

  it.each([
    [{ format: "notion" }, "format", "must be one of"],
    [{ role: "index" }, "role", "must be one of"],
    [{ sources: { maxAge: { git: "five minutes" } } }, "sources.maxAge.git", "duration"],
    [{ sources: { allow: [{ kind: "git" }] } }, "sources.allow[0].host", "is required"],
    [
      { sources: { allow: [{ kind: "http", host: "https://docs.example.com" }] } },
      "sources.allow[0].host",
      "host name",
    ],
    [
      { sources: { allow: [{ kind: "http", host: "docs.example.com", path: "docs" }] } },
      "sources.allow[0].path",
      "starting with '/'",
    ],
    ...[
      "127.0.0.1",
      "0x7f000001",
      "a.123",
      "docs.example.com:0",
      "docs.example.com:65536",
      "Docs.Example.com",
      "*.*.example.com",
    ].map((h): [object, string, string] => [
      { sources: { allow: [{ kind: "http", host: h }] } },
      "sources.allow[0].host",
      "host name",
    ]),
    [
      { sources: { allow: [{ kind: "git", host: "github.com", repo: "org" }] } },
      "sources.allow[0].repo",
      "owner/name",
    ],
    [
      { sources: { allow: [{ kind: "http", host: "a.example.com", repo: "x/y" }] } },
      "sources.allow[0].repo",
      "unknown key",
    ],
    [{ sources: { allowRegexExtractor: "yes" } }, "sources.allowRegexExtractor", "true or false"],
    [{ write: { mode: "push" } }, "write.mode", "must be one of"],
    [{ write: { attribution: "full" } }, "write.attribution", "must be one of"],
    [{ write: { gate: "auto" } }, "write.gate", "must be one of"],
    [{ write: { log: "yes" } }, "write.log", "true or false"],
    [{ research: { inline: 1 } }, "research.inline", "true or false"],
  ])("rejects %j", (value, path, text) => {
    expectError(validateStoreConfig(value), path, text);
  });

  // A misspelled key must not silently fall back to a default (e.g. `mod: disabled` → writes on).
  it.each([
    [{ write: { mod: "disabled" } }, "write.mod"],
    [{ sources: { alow: [] } }, "sources.alow"],
    [{ future: true }, "future"],
  ])("rejects unknown key in %j", (value, path) => {
    expectError(validateStoreConfig(value), path, "unknown key");
  });

  it.each([
    [
      { sources: { allow: [{ kind: "git", host: "github.com", path: "../x" }] } },
      "sources.allow[0].path",
      "'..'",
    ],
    [
      { sources: { allow: [{ kind: "git", host: "github.com", path: "/docs" }] } },
      "sources.allow[0].path",
      "relative",
    ],
    [
      { sources: { allow: [{ kind: "http", host: "a.example.com", path: "/a/../b" }] } },
      "sources.allow[0].path",
      "'..'",
    ],
  ])("rejects unsafe allow-rule path %j", (value, path, text) => {
    expectError(validateStoreConfig(value), path, text);
  });
});

describe("deployment config", () => {
  const example = {
    stores: [
      {
        id: "main",
        path: "/data/stores/main",
        remote: "https://github.com/example-org/knowledge.git",
        branch: "main",
        refresh: "60s",
      },
    ],
    directories: [
      { remote: "https://github.com/example-org/silica-directory.git", branch: "main" },
    ],
    state: "/data/state",
    server: {
      bind: "127.0.0.1",
      port: 8787,
      tokens: [{ label: "team-x", env: "SILICA_TOKEN_TEAM_X" }],
    },
    egress: {
      allow: [
        { kind: "git", host: "github.com" },
        { kind: "http", host: "docs.example.com" },
      ],
    },
    credentials: { github: { tokenEnv: "SILICA_GITHUB_TOKEN" } },
    research: { adapter: "none" },
    deadlineMs: 200000,
  };

  it("reads the documented example", () => {
    const result = validateDeploymentConfig(example);
    expect(result).toEqual({
      ok: true,
      warnings: [],
      value: {
        ...example,
        stores: [{ ...example.stores[0], refresh: 60_000 }],
        directories: [{ ...example.directories[0], autoClone: false }],
      },
    });
  });

  it("reads the OAuth resource-server block", () => {
    const r = validateDeploymentConfig({
      server: {
        oauth: {
          issuer: "https://idp.example.com/realm",
          resource: "https://s.example.com/mcp",
          scopes: ["silica:use"],
        },
      },
    });
    expect(r.ok && r.value.server.oauth).toEqual({
      issuer: "https://idp.example.com/realm",
      resource: "https://s.example.com/mcp",
      scopes: ["silica:use"],
      labelClaim: "sub",
    });
  });

  it("applies defaults", () => {
    expect(validateDeploymentConfig({})).toEqual({
      ok: true,
      warnings: [],
      value: {
        stores: [],
        directories: [],
        server: { bind: "127.0.0.1", port: 8787, tokens: [] },
        credentials: {},
        research: { adapter: "none" },
        deadlineMs: 200_000,
      },
    });
  });

  it("accepts GitLab credentials with self-managed hosts", () => {
    const gitlab = { tokenEnv: "SILICA_GITLAB_TOKEN", hosts: ["gitlab.example.com"] };
    const result = validateDeploymentConfig({ credentials: { gitlab } });
    expect(result.ok && result.value.credentials.gitlab).toEqual(gitlab);
  });

  it("accepts GitHub App credentials", () => {
    const github = {
      app: { idEnv: "APP_ID", keyEnv: "APP_KEY", installationEnv: "APP_INSTALLATION" },
    };
    const result = validateDeploymentConfig({ credentials: { github } });
    expect(result.ok && result.value.credentials.github).toEqual(github);
  });

  it("reads a harness for research, with defaults", () => {
    const claude = validateDeploymentConfig({
      research: { adapter: "harness", harness: { kind: "claude-code", maxBudgetUsd: 0.5 } },
    });
    expect(claude.ok && claude.value.research).toEqual({
      adapter: "harness",
      harness: { kind: "claude-code", command: ["claude"], timeoutMs: 280_000, maxBudgetUsd: 0.5 },
    });
    const other = validateDeploymentConfig({
      research: { adapter: "harness", harness: { kind: "command", command: ["pi", "--json"] } },
    });
    expect(other.ok && other.value.research.harness?.command).toEqual(["pi", "--json"]);
  });

  it("reads a chat model for research, with defaults", () => {
    const chat = validateDeploymentConfig({
      research: {
        adapter: "chat",
        chat: {
          api: "anthropic",
          model: "claude-sonnet-5-5",
          apiKeyEnv: "ANTHROPIC_API_KEY",
          search: { url: "https://search.example.com/api", apiKeyEnv: "SEARCH_KEY" },
        },
      },
    });
    expect(chat.ok && chat.value.research).toEqual({
      adapter: "chat",
      chat: {
        api: "anthropic",
        model: "claude-sonnet-5-5",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        maxSteps: 8,
        maxTokens: 4_096,
        maxTotalTokens: 100_000,
        timeoutMs: 180_000,
        search: { url: "https://search.example.com/api", apiKeyEnv: "SEARCH_KEY" },
      },
    });
    const local = validateDeploymentConfig({
      research: {
        adapter: "chat",
        chat: { api: "openai", model: "llama", baseUrl: "https://llm.example.com/v1" },
      },
    });
    expect(local.ok && local.value.research.chat?.apiKeyEnv).toBeUndefined();
  });

  it("accepts plain branch names", () => {
    for (const branch of ["main", "release/1.0", "team-x_fix+2"]) {
      const result = validateDeploymentConfig({ stores: [{ id: "a", path: "/x", branch }] });
      expect(result.ok && result.value.stores[0]?.branch).toBe(branch);
    }
  });

  it.each([
    [{ stores: [{ id: "a" }] }, "stores[0]", "needs a path or a remote"],
    [{ stores: [{ id: "Main", path: "/x" }] }, "stores[0].id", "lowercase"],
    [
      { stores: [{ id: "a", path: "/x", branch: "--upload-pack=x" }] },
      "stores[0].branch",
      "branch name",
    ],
    [
      { stores: [{ id: "a", path: "/x", branch: "main:other" }] },
      "stores[0].branch",
      "branch name",
    ],
    [{ stores: [{ id: "a", path: "/x", branch: "a..b" }] }, "stores[0].branch", "branch name"],
    [
      { directories: [{ remote: "https://example.com/d.git", branch: "-x" }] },
      "directories[0].branch",
      "branch name",
    ],
    [
      {
        stores: [
          { id: "a", path: "/x" },
          { id: "a", path: "/y" },
        ],
      },
      "stores[1].id",
      "duplicate store id",
    ],
    [
      { stores: [{ id: "a", remote: "https://user:pw@github.com/o/r.git" }] },
      "stores[0].remote",
      "credentials",
    ],
    [{ directories: [{ branch: "main" }] }, "directories[0].remote", "is required"],
    [{ server: { port: 70000 } }, "server.port", "at most 65535"],
    [
      {
        server: {
          oauth: { issuer: "http://idp.example.com", resource: "https://s.example.com/mcp" },
        },
      },
      "server.oauth.issuer",
      "https URL",
    ],
    [
      { server: { oauth: { issuer: "https://idp.example.com" } } },
      "server.oauth.resource",
      "is required",
    ],
    [
      {
        server: {
          oauth: {
            issuer: "https://i.example.com",
            resource: "https://s.example.com/mcp",
            secret: "x",
          },
        },
      },
      "server.oauth.secret",
      "unknown",
    ],
    [
      { server: { tokens: [{ label: "x", token: "s3cret" }] } },
      "server.tokens[0].token",
      "must not be written in the config",
    ],
    [
      { server: { tokens: [{ label: "x", env: "lower" }] } },
      "server.tokens[0].env",
      "environment variable",
    ],
    [
      {
        server: {
          tokens: [
            { label: "x", env: "A" },
            { label: "x", env: "B" },
          ],
        },
      },
      "server.tokens[1].label",
      "duplicate",
    ],
    [{ credentials: { github: { tokenEnv: "A", app: {} } } }, "credentials.github", "exactly one"],
    [{ credentials: { github: { token: "ghp_x" } } }, "credentials.github.token", "unknown key"],
    [{ research: { adapter: "gpt" } }, "research.adapter", "must be one of"],
    [{ research: { adapter: "harness" } }, "research.harness", "required when adapter is harness"],
    [
      { research: { harness: { kind: "command" } } },
      "research.harness.command",
      "must name a program",
    ],
    [{ research: { harness: { kind: "tool" } } }, "research.harness.kind", "must be one of"],
    [
      { research: { harness: { kind: "command", command: ["x"], maxTurns: 3 } } },
      "research.harness",
      "only to kind claude-code",
    ],
    [
      { research: { harness: { kind: "claude-code", maxBudgetUsd: 0 } } },
      "research.harness.maxBudgetUsd",
      "above 0",
    ],
    [
      { research: { harness: { kind: "claude-code", command: [""] } } },
      "research.harness.command[0]",
      "must not be empty",
    ],
    [{ research: { adapter: "chat" } }, "research.chat", "required when adapter is chat"],
    [
      { research: { chat: { api: "anthropic", model: "m" } } },
      "research.chat.apiKeyEnv",
      "required",
    ],
    [{ research: { chat: { api: "gemini", model: "m" } } }, "research.chat.api", "must be one of"],
    [{ research: { chat: { api: "openai" } } }, "research.chat.model", "required"],
    [
      { research: { chat: { api: "openai", model: "m", baseUrl: "http://llm.local/v1" } } },
      "research.chat.baseUrl",
      "https URL",
    ],
    [
      { research: { chat: { api: "openai", model: "m", baseUrl: "https://u:p@llm.example.com" } } },
      "research.chat.baseUrl",
      "without credentials",
    ],
    [
      { research: { chat: { api: "openai", model: "m", maxSteps: 0 } } },
      "research.chat.maxSteps",
      "at least 1",
    ],
    [
      { research: { chat: { api: "openai", model: "m", apiKey: "sk-x" } } },
      "research.chat.apiKey",
      "unknown key",
    ],
    [
      {
        research: {
          chat: { api: "openai", model: "m", search: { url: "https://s.example.com/?q=" } },
        },
      },
      "research.chat.search.url",
      "https URL",
    ],
    [{ deadlineMs: 10 }, "deadlineMs", "at least 1000"],
    [{ egress: { allow: [{ kind: "ftp" }] } }, "egress.allow[0].kind", "must be one of"],
    // Misspelled security keys fail closed instead of meaning "no bound" / "ignored".
    [{ egres: { allow: [] } }, "egres", "unknown key"],
    [{ credentials: { gitlab: { token: "glpat-x" } } }, "credentials.gitlab.token", "unknown key"],
    [{ credentials: { gitlab: {} } }, "credentials.gitlab.tokenEnv", "required"],
    [
      { credentials: { gitlab: { tokenEnv: "A", hosts: ["10.0.0.1"] } } },
      "credentials.gitlab.hosts[0]",
      "host name",
    ],
    [
      { server: { tokens: [{ label: "x", env: "A", note: 1 }] } },
      "server.tokens[0].note",
      "unknown key",
    ],
    [
      { stores: [{ id: "a", remote: "ssh://ghp_abc123@github.com/o/r.git" }] },
      "stores[0].remote",
      "credentials",
    ],
  ])("rejects %j", (value, path, text) => {
    expectError(validateDeploymentConfig(value), path, text);
  });
});
