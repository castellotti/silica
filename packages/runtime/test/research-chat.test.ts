import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowRule, ChatConfig, Fetcher, ResearchBrief } from "@castellotti/core";
import { buildBrief } from "@castellotti/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatError, chatResearcher, Engine, loadDeploymentConfig } from "../src/index.ts";

const allow: AllowRule[] = [{ kind: "http", host: "docs.example.com" }];
const brief: ResearchBrief = buildBrief({
  store: "docs",
  gapId: "gap1",
  terms: ["servic", "port"],
  key: "services/service-a#port",
  nearby: [],
  allow,
});
const far = { expiresAt: Date.now() + 60_000 };
const finding = { value: "port 8787", source: { kind: "http", url: "https://docs.example.com/a" } };
const answer = JSON.stringify({ findings: [finding] });

interface Seen {
  url: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: a request body is read loosely in tests
  body: any;
}

/** A chat API that answers with the given replies in order, and records what it was sent. */
function mock(replies: Array<object | { status: number; body: string }>) {
  const seen: Seen[] = [];
  const queue = [...replies];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = queue.shift();
    if (next === undefined) throw new Error("the mock has no more replies");
    if ("status" in next) return new Response(next.body, { status: next.status });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function pages(text = "The service listens on port 8787.") {
  const asked: Array<{ allow: readonly AllowRule[] }> = [];
  const http: Fetcher = {
    kind: "http",
    probe: async () => ({ ok: true, rev: "r" }),
    fetch: async (src) => {
      return url(src) === "https://docs.example.com/missing"
        ? { ok: false, reason: "not-found", detail: "404" }
        : { ok: true, rev: "r", text, mediaType: "text/plain" };
    },
  };
  return {
    asked,
    fetchers: (a: readonly AllowRule[]) => {
      asked.push({ allow: a });
      return { http };
    },
  };
}

function url(src: unknown): string | undefined {
  return typeof src === "object" && src !== null && "url" in src ? String(src.url) : undefined;
}

const anthropicConfig: ChatConfig = {
  api: "anthropic",
  model: "claude-sonnet-5-5",
  apiKeyEnv: "TEST_KEY",
  maxSteps: 4,
  maxTokens: 1024,
  maxTotalTokens: 10_000,
  timeoutMs: 20_000,
};
const openaiConfig: ChatConfig = {
  api: "openai",
  model: "local-model",
  baseUrl: "https://llm.example.com/v1",
  apiKeyEnv: "TEST_KEY",
  maxSteps: 4,
  maxTokens: 1024,
  maxTotalTokens: 10_000,
  timeoutMs: 20_000,
};

const anthropicTool = (id: string, input: unknown, name = "fetch_source") => ({
  stop_reason: "tool_use",
  content: [
    { type: "text", text: "Let me look." },
    { type: "tool_use", id, name, input },
  ],
  usage: { input_tokens: 100, output_tokens: 20 },
});
const anthropicText = (text: string) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text }],
  usage: { input_tokens: 150, output_tokens: 30 },
});
const openaiTool = (id: string, args: unknown, name = "fetch_source") => ({
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    },
  ],
  usage: { total_tokens: 120 },
});
const openaiText = (text: string) => ({
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
  usage: { total_tokens: 180 },
});

const read = { source: { kind: "http", url: "https://docs.example.com/a" } };

function researcher(
  chat: ChatConfig,
  replies: Array<object | { status: number; body: string }>,
  extra: { search?: ChatConfig["search"]; env?: NodeJS.ProcessEnv } = {},
) {
  const m = mock(replies);
  const p = pages();
  const r = chatResearcher({
    chat: { ...chat, ...(extra.search ? { search: extra.search } : {}) },
    fetchers: p.fetchers,
    env: extra.env ?? { TEST_KEY: "sk-test", SEARCH_KEY: "search-secret" },
    fetch: m.fetchImpl,
  });
  return { r, ...m, pages: p };
}

describe("chatResearcher with the Anthropic Messages API", () => {
  it("runs a tool-use round trip and returns the findings", async () => {
    const {
      r,
      seen,
      pages: p,
    } = researcher(anthropicConfig, [anthropicTool("tu_1", read), anthropicText(answer)]);
    expect(await r.research(brief, far)).toEqual([finding]);

    expect(seen).toHaveLength(2);
    expect(seen[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-test");
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]?.body.model).toBe("claude-sonnet-5-5");
    expect(seen[0]?.body.max_tokens).toBe(1024);
    expect(seen[0]?.body.tools.map((t: { name: string }) => t.name)).toEqual(["fetch_source"]);
    expect(seen[0]?.body.tools[0].input_schema.type).toBe("object");
    expect(seen[0]?.body.messages[0].content).toContain("services/service-a#port");
    // the tool result goes back in a user message that names the call
    const reply = seen[1]?.body.messages.at(-1);
    expect(reply.role).toBe("user");
    expect(reply.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tu_1" });
    expect(reply.content[0].content).toContain("port 8787");
    // sources are fetched under the brief's allowlist
    expect(p.asked[0]?.allow).toEqual(allow);
  });

  it("returns no findings when the model found none", async () => {
    const { r } = researcher(anthropicConfig, [anthropicText('{"findings":[]}')]);
    expect(await r.research(brief, far)).toEqual([]);
  });

  it("reads JSON from a fenced block", async () => {
    const { r } = researcher(anthropicConfig, [
      anthropicText(`Here you go:\n\`\`\`json\n${answer}\n\`\`\``),
    ]);
    expect(await r.research(brief, far)).toEqual([finding]);
  });

  it("tells the model a source could not be read, and goes on", async () => {
    const { r, seen } = researcher(anthropicConfig, [
      anthropicTool("tu_1", { source: { kind: "http", url: "https://docs.example.com/missing" } }),
      anthropicTool("tu_2", { source: { kind: "attested", by: "me" } }),
      anthropicTool("tu_3", { source: "nonsense" }),
      anthropicText('{"findings":[]}'),
    ]);
    expect(await r.research(brief, far)).toEqual([]);
    const results = seen.slice(1).map((s) => s.body.messages.at(-1).content[0]);
    expect(results.every((x) => x.is_error === true)).toBe(true);
    expect(results[0].content).toContain("not-found");
    expect(results[1].content).toContain("Only http and git");
    expect(results[2].content).toContain("not valid");
  });

  it("answers an unknown tool with an error", async () => {
    const { r, seen } = researcher(anthropicConfig, [
      anthropicTool("tu_1", { cmd: "ls" }, "run_shell"),
      anthropicText('{"findings":[]}'),
    ]);
    await r.research(brief, far);
    const result = seen[1]?.body.messages.at(-1).content[0];
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("no tool named run_shell");
  });
});

describe("chatResearcher with an OpenAI-compatible endpoint", () => {
  it("runs a tool-use round trip", async () => {
    const { r, seen } = researcher(openaiConfig, [openaiTool("call_1", read), openaiText(answer)]);
    expect(await r.research(brief, far)).toEqual([finding]);
    expect(seen[0]?.url).toBe("https://llm.example.com/v1/chat/completions");
    expect(seen[0]?.headers.authorization).toBe("Bearer sk-test");
    expect(seen[0]?.body.model).toBe("local-model");
    expect(seen[0]?.body.tools[0]).toMatchObject({
      type: "function",
      function: { name: "fetch_source" },
    });
    expect(seen[0]?.body.messages[0].role).toBe("system");
    const tool = seen[1]?.body.messages.at(-1);
    expect(tool).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(tool.content).toContain("port 8787");
  });

  it("needs no key when none is configured", async () => {
    const { apiKeyEnv: _unused, ...open } = openaiConfig;
    const { r, seen } = researcher(open, [openaiText('{"findings":[]}')]);
    await r.research(brief, far);
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  it("reports arguments that are not JSON to the model", async () => {
    const bad = openaiTool("call_1", {});
    // biome-ignore lint/suspicious/noExplicitAny: building a malformed reply
    (bad.choices[0] as any).message.tool_calls[0].function.arguments = "{not json";
    const { r, seen } = researcher(openaiConfig, [bad, openaiText('{"findings":[]}')]);
    await r.research(brief, far);
    expect(seen[1]?.body.messages.at(-1).content).toContain("not a JSON object");
  });
});

describe("web_search", () => {
  const search = { url: "https://search.example.com/api", apiKeyEnv: "SEARCH_KEY" };

  it("is offered, and runs against the configured endpoint, when set", async () => {
    const searchedUrls: string[] = [];
    const m = mock([
      anthropicTool("tu_1", { query: "service a port" }, "web_search"),
      anthropicText('{"findings":[]}'),
    ]);
    const asSearch = (async (url: string, init: RequestInit) => {
      if (!url.startsWith("https://search.example.com")) return m.fetchImpl(url, init);
      searchedUrls.push(url);
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer search-secret");
      return new Response(
        JSON.stringify({
          results: [{ title: "Service A", url: "https://docs.example.com/a", snippet: "port" }],
        }),
      );
    }) as unknown as typeof fetch;
    const r = chatResearcher({
      chat: { ...anthropicConfig, search },
      fetchers: pages().fetchers,
      env: { TEST_KEY: "sk-test", SEARCH_KEY: "search-secret" },
      fetch: asSearch,
    });
    await r.research(brief, far);
    expect(m.seen[0]?.body.tools.map((t: { name: string }) => t.name)).toEqual([
      "fetch_source",
      "web_search",
    ]);
    expect(searchedUrls).toEqual(["https://search.example.com/api?q=service%20a%20port"]);
    const result = m.seen[1]?.body.messages.at(-1).content[0];
    expect(result.is_error).toBeUndefined();
    expect(result.content).toContain("https://docs.example.com/a");
  });

  it("is not offered, and is refused if asked for, when no endpoint is set", async () => {
    const { r, seen } = researcher(anthropicConfig, [
      anthropicTool("tu_1", { query: "x" }, "web_search"),
      anthropicText('{"findings":[]}'),
    ]);
    await r.research(brief, far);
    expect(seen[0]?.body.tools).toHaveLength(1);
    expect(seen[1]?.body.messages.at(-1).content[0].is_error).toBe(true);
  });
});

describe("hardening", () => {
  it("never follows a redirect with the key, and bounds the answer it reads", async () => {
    const inits: RequestInit[] = [];
    const big = (async (_url: string, init: RequestInit) => {
      inits.push(init);
      return new Response("x".repeat(9 * 1024 * 1024), { status: 200 });
    }) as unknown as typeof fetch;
    const r = chatResearcher({
      chat: anthropicConfig,
      fetchers: pages().fetchers,
      env: { TEST_KEY: "sk-test" },
      fetch: big,
    });
    await expect(r.research(brief, far)).rejects.toThrow(/too large/);
    expect(inits[0]?.redirect).toBe("error");
  });

  it("tells the model when a fetcher throws, and goes on", async () => {
    const throwing = {
      http: {
        kind: "http",
        probe: async () => ({ ok: true, rev: "r" }),
        fetch: async () => {
          throw new Error("boom");
        },
      } as Fetcher,
    };
    const m = mock([
      anthropicTool("tu_1", { source: { kind: "http", url: "https://docs.example.com/a" } }),
      anthropicText('{"findings":[]}'),
    ]);
    const r = chatResearcher({
      chat: anthropicConfig,
      fetchers: () => throwing,
      env: { TEST_KEY: "sk-test" },
      fetch: m.fetchImpl,
    });
    expect(await r.research(brief, far)).toEqual([]);
    const result = m.seen[1]?.body.messages.at(-1).content[0];
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("boom");
  });
});

describe("limits and invalid answers", () => {
  it("stops a model that keeps asking for tools", async () => {
    const { r, seen } = researcher(
      { ...anthropicConfig, maxSteps: 3 },
      Array.from({ length: 5 }, (_, i) => anthropicTool(`tu_${i}`, read)),
    );
    await expect(r.research(brief, far)).rejects.toThrow(/did not answer within 3 steps/);
    expect(seen).toHaveLength(3);
  });

  it("stops a model that uses more tokens than allowed", async () => {
    const { r, seen } = researcher({ ...anthropicConfig, maxTotalTokens: 1_000 }, [
      { ...anthropicTool("tu_1", read), usage: { input_tokens: 900, output_tokens: 200 } },
      anthropicText(answer),
    ]);
    await expect(r.research(brief, far)).rejects.toThrow(/more than 1000 tokens/);
    expect(seen).toHaveLength(1);
  });

  it("refuses a final answer that is not JSON", async () => {
    const { r } = researcher(anthropicConfig, [anthropicText("The port is 8787.")]);
    await expect(r.research(brief, far)).rejects.toThrow(/not JSON/);
  });

  it("refuses an answer that is not valid findings, whole", async () => {
    const bad = JSON.stringify({
      findings: [finding, { value: "x", source: { kind: "attested", by: "me" } }],
    });
    const { r } = researcher(anthropicConfig, [anthropicText(bad)]);
    await expect(r.research(brief, far)).rejects.toThrow(/not valid.*attested/);
  });

  it("reports an answer cut off by the token limit", async () => {
    const { r } = researcher(anthropicConfig, [
      { stop_reason: "max_tokens", content: [{ type: "text", text: "{" }] },
    ]);
    await expect(r.research(brief, far)).rejects.toThrow(/cut off/);
    const o = researcher(openaiConfig, [
      { choices: [{ finish_reason: "length", message: { content: "{" } }] },
    ]);
    await expect(o.r.research(brief, far)).rejects.toThrow(/cut off/);
  });

  it("reports a refusal", async () => {
    const { r } = researcher(anthropicConfig, [{ stop_reason: "refusal", content: [] }]);
    await expect(r.research(brief, far)).rejects.toThrow(/declined/);
  });

  it("reports an API error without the key", async () => {
    const { r } = researcher(anthropicConfig, [{ status: 401, body: "invalid x-api-key" }]);
    const error = await r.research(brief, far).catch((e) => e);
    expect(error).toBeInstanceOf(ChatError);
    expect(error.message).toMatch(/answered 401: invalid x-api-key/);
    expect(error.message).not.toContain("sk-test");
  });

  it("says when the key variable is not set", async () => {
    const { r, seen } = researcher(anthropicConfig, [anthropicText(answer)], { env: {} });
    await expect(r.research(brief, far)).rejects.toThrow(/TEST_KEY is not set/);
    expect(seen).toHaveLength(0);
  });

  it("is bounded by the deadline it is given", async () => {
    const { r } = researcher(anthropicConfig, [anthropicText(answer)]);
    await expect(r.research(brief, { expiresAt: Date.now() - 1 })).rejects.toThrow(/no time left/);
    const slow = chatResearcher({
      chat: anthropicConfig,
      fetchers: pages().fetchers,
      env: { TEST_KEY: "k" },
      fetch: ((_: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })) as unknown as typeof fetch,
    });
    await expect(slow.research(brief, { expiresAt: Date.now() + 300 })).rejects.toThrow(
      /ran out of time/,
    );
  });
});

describe("the configured chat adapter", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "silica-chat-test-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function engineFor(research: string): Promise<Engine> {
    const root = await mkdtemp(join(dir, "deploy-"));
    await writeFile(join(root, "silica.config.yaml"), `state: state\nresearch:\n${research}`);
    return Engine.start({ ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))) });
  }

  it("is the researcher when research.adapter is chat", async () => {
    const engine = await engineFor(
      "  adapter: chat\n  chat: { api: openai, model: m, baseUrl: 'https://llm.example.com/v1' }\n",
    );
    expect(engine.canResearch).toBe(true);
    engine.close();
  });
});
