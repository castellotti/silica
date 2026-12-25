import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, loadDeploymentConfig } from "@castellotti/runtime";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSilicaServer,
  fitLookup,
  LookupOutput,
  PromoteOutput,
  ProposeOutput,
  type SilicaServerOptions,
  StatusOutput,
  SubmitOutput,
  VerifyOutput,
} from "../src/index.ts";
import { fit } from "../src/limit.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");
const A = "services/service-a";

let root: string;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  if (root) await rm(root, { recursive: true, force: true });
});

interface Connected {
  client: Client;
  engine: Engine;
  store: string;
}

/** The fixture store (write mode as given) behind an engine, a server and an in-process client. */
async function connect(
  mode = "disabled",
  options: SilicaServerOptions = {},
  stores = 1,
  deployment = "",
): Promise<Connected> {
  root = await mkdtemp(join(tmpdir(), "silica-mcp-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  const config = join(store, ".silica/config.yaml");
  await writeFile(
    config,
    (await readFile(config, "utf8")).replace("mode: disabled", `mode: ${mode}`),
  );
  let entries = "  - { id: main, path: store }\n";
  if (stores > 1) {
    await cp(store, join(root, "second"), { recursive: true });
    entries += "  - { id: second, path: second }\n";
  }
  await writeFile(
    join(root, "silica.config.yaml"),
    `stores:\n${entries}state: state\n${deployment}`,
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  const server = await createSilicaServer(engine, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  closers.push(async () => {
    await client.close();
    await engine.settled();
    engine.close();
  });
  return { client, engine, store };
}

type Structured = Record<string, unknown> & { truncated?: { note: string } };

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return {
    result,
    data: result.structuredContent as Structured,
    text: (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "",
  };
}

describe("the tools", () => {
  it("offers silica_propose only where repositories are listed, and says so in status", async () => {
    const repo = "https://git.example.com/team-x/service-b";
    const { client } = await connect(
      "disabled",
      {},
      1,
      `upstream:\n  repos:\n    - { repo: ${repo}, writer: gitlab }\n`,
    );
    const { tools } = await client.listTools();
    const propose = tools.find((t) => t.name === "silica_propose");
    expect(propose?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(propose?.inputSchema).toMatchObject({ type: "object" });
    const status = await call(client, "silica_status");
    expect(status.data.upstream).toEqual({ repos: 1 });
    expect(status.text).not.toContain("git.example.com");
    const refused = await call(client, "silica_propose", {
      fact: "services/service-b#retention",
      target: { repo: "https://git.example.com/team-x/other", path: "README.md" },
      edit: { kind: "append-section", heading: "Retention", text: "30 days" },
    });
    expect(refused.data).toMatchObject({ outcome: "refused", reason: "repo-not-listed" });
    expect(ProposeOutput.safeParse(refused.data).success).toBe(true);
  });

  it("promotes only a fact that rests on a person's word, from a source the store allows", async () => {
    const { client } = await connect("recipe");
    const checked = await call(client, "silica_promote", { fact: "services/service-b#rate-limit" });
    expect(checked.data).toMatchObject({ outcome: "rejected", reason: "not-attested" });
    const elsewhere = await call(client, "silica_promote", {
      fact: "services/service-b#retention",
      source: { kind: "file", path: "docs/README.md" },
    });
    expect(elsewhere.data).toMatchObject({
      outcome: "refused",
      reason: "source-not-allowed",
      allow: { list: "sources.allow", rule: { kind: "file", path: "docs/README.md" } },
    });
    expect(PromoteOutput.safeParse(elsewhere.data).success).toBe(true);
    await writeFile(
      join(root, "store", "snapshots/service-b/README.md"),
      "# service-b\n\n## Retention\n\nRequest logs are kept for 30 days.\n",
    );
    const accepted = await call(client, "silica_promote", {
      fact: "services/service-b#retention",
      source: { kind: "file", path: "snapshots/service-b/README.md" },
      extract: { kind: "md-section", heading: "Retention" },
    });
    expect(accepted.data).toMatchObject({ outcome: "accepted", mode: "derived" });
    expect(PromoteOutput.safeParse(accepted.data).success).toBe(true);
  });

  it("lists the five tools with schemas, descriptions and honest annotations", async () => {
    const { client } = await connect("disabled");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "silica_lookup",
      "silica_promote",
      "silica_status",
      "silica_submit",
      "silica_verify",
    ]);
    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(80);
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.outputSchema).toMatchObject({ type: "object" });
    }
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    // With writing disabled, nothing a call does can change the store.
    expect(by.silica_lookup).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(by.silica_submit).toMatchObject({ readOnlyHint: true });
    expect(by.silica_promote).toMatchObject({ readOnlyHint: true });
    expect(by.silica_verify).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(by.silica_status).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  it("does not call lookup or submit read-only when the store may be written", async () => {
    const { client } = await connect("recipe");
    const by = Object.fromEntries(
      (await client.listTools()).tools.map((t) => [t.name, t.annotations]),
    );
    expect(by.silica_lookup).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(by.silica_submit).toMatchObject({ readOnlyHint: false });
    expect(by.silica_verify).toMatchObject({ readOnlyHint: true });
    expect(by.silica_status).toMatchObject({ readOnlyHint: true });
  });

  it("silica_lookup answers with verdicts, as data and as the same data in text", async () => {
    const { client } = await connect();
    const { data, text, result } = await call(client, "silica_lookup", {
      query: "service-a port",
      limit: 3,
    });
    expect(result.isError).toBeFalsy();
    const parsed = LookupOutput.parse(data);
    expect(parsed.facts[0]).toMatchObject({
      store: "main",
      key: `${A}#port`,
      verdict: { verified: true, level: "re-derived" },
    });
    expect(parsed.stores).toEqual([expect.objectContaining({ id: "main", coverage: "covered" })]);
    expect(JSON.parse(text)).toEqual(data);
  });

  it("silica_lookup says when the store does not cover a question", async () => {
    const { client } = await connect();
    const { data } = await call(client, "silica_lookup", { query: "zebra migration patterns" });
    const parsed = LookupOutput.parse(data);
    expect(parsed.coverage).toBe("not-covered");
    expect(parsed.facts).toEqual([]);
  });

  it("silica_lookup searches every store when none is named, and labels the hits", async () => {
    const { client } = await connect("disabled", {}, 2);
    const { data } = await call(client, "silica_lookup", { query: "service-a port" });
    const parsed = LookupOutput.parse(data);
    expect(parsed.stores.map((s) => s.id).sort()).toEqual(["main", "second"]);
    expect(new Set(parsed.facts.map((f) => f.store))).toEqual(new Set(["main", "second"]));
    const one = LookupOutput.parse(
      (await call(client, "silica_lookup", { query: "service-a port", store: "second" })).data,
    );
    expect(one.stores.map((s) => s.id)).toEqual(["second"]);
  });

  it("silica_lookup takes 'queries' (its input schema shows it) and answers them in one call", async () => {
    const { client } = await connect();
    const lookup = (await client.listTools()).tools.find((t) => t.name === "silica_lookup");
    expect(lookup?.inputSchema.properties?.queries).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: { type: "string", minLength: 1, maxLength: 1000 },
    });
    const { data, result } = await call(client, "silica_lookup", {
      queries: ["service-a port", "service-b rate limit", "zebra migration patterns"],
      limit: 4,
    });
    expect(result.isError).toBeFalsy();
    const parsed = LookupOutput.parse(data);
    const keys = parsed.facts.map((f) => f.key);
    expect(keys).toContain(`${A}#port`);
    expect(keys).toContain("services/service-b#rate-limit");
    expect(parsed.queries?.map((q) => [q.store, q.query])).toEqual([
      ["main", "service-a port"],
      ["main", "service-b rate limit"],
      ["main", "zebra migration patterns"],
    ]);
    // Each search has the gap it has when asked alone.
    for (const q of parsed.queries ?? []) {
      const alone = LookupOutput.parse(
        (await call(client, "silica_lookup", { query: q.query, limit: 4 })).data,
      );
      expect(q.gapId).toBe(alone.research?.[0]?.gapId);
    }
    const zebra = parsed.queries?.find((q) => q.query === "zebra migration patterns");
    expect(zebra).toMatchObject({ keys: [], gapId: expect.any(String) });
    expect(parsed.research?.[0]?.query).toBeDefined();
  });

  it("silica_lookup answers one search in 'queries' as it answers 'query'", async () => {
    const { client } = await connect();
    const one = (await call(client, "silica_lookup", { query: "service-a port" })).data;
    const many = (await call(client, "silica_lookup", { queries: ["service-a port"] })).data;
    expect(many).toEqual(one);
  });

  it("silica_lookup refuses both or neither of 'query' and 'queries'", async () => {
    const { client } = await connect();
    for (const args of [{ query: "a", queries: ["b"] }, {}]) {
      const result = await client.callTool({ name: "silica_lookup", arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Give exactly one of 'query' or 'queries'.");
    }
    const empty = await client.callTool({ name: "silica_lookup", arguments: { queries: [] } });
    expect(empty.isError).toBe(true);
  });

  it("silica_lookup takes 'within' (its input schema shows it) and confines the lookup to it", async () => {
    const { client } = await connect();
    const lookup = (await client.listTools()).tools.find((t) => t.name === "silica_lookup");
    expect(lookup?.inputSchema.properties).toHaveProperty("within");
    expect(lookup?.inputSchema.properties?.within).toMatchObject({
      type: "array",
      maxItems: 2000,
      items: { type: "string", minLength: 1, maxLength: 400 },
    });
    const keys = async (args: Record<string, unknown>) =>
      LookupOutput.parse((await call(client, "silica_lookup", args)).data).facts.map((f) => f.key);
    const all = await keys({ query: "service port", limit: 20 });
    expect(all.some((k) => !k.startsWith("services/service-a#"))).toBe(true);
    const scoped = await keys({ query: "service port", limit: 20, within: ["services/service-a"] });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((k) => k.startsWith("services/service-a#"))).toBe(true);
  });

  it("silica_lookup applies 'within' to each store when it searches several", async () => {
    const { client } = await connect("disabled", {}, 2);
    const { data } = await call(client, "silica_lookup", {
      query: "service port",
      limit: 20,
      within: ["services/service-a"],
    });
    const parsed = LookupOutput.parse(data);
    expect(new Set(parsed.facts.map((f) => f.store))).toEqual(new Set(["main", "second"]));
    expect(parsed.facts.every((f) => f.key.startsWith("services/service-a#"))).toBe(true);
  });

  it("silica_lookup refuses 'within' outside its limits", async () => {
    const { client } = await connect();
    for (const within of [
      [""],
      ["x".repeat(401)],
      Array.from({ length: 2001 }, (_, i) => `t/${i}`),
      ["/services"],
      ["services/../x"],
    ]) {
      const { result } = await call(client, "silica_lookup", { query: "port", within });
      expect(result.isError).toBe(true);
    }
  });

  it("silica_lookup reports an unknown store as a tool error", async () => {
    const { client } = await connect();
    const { result, text } = await call(client, "silica_lookup", { query: "port", store: "nope" });
    expect(result.isError).toBe(true);
    expect(text).toContain("nope");
  });

  it("silica_verify checks keys against their sources", async () => {
    const { client, store } = await connect();
    const ok = await call(client, "silica_verify", { keys: [`${A}#port`, `${A}#build-command`] });
    expect(VerifyOutput.parse(ok.data)).toMatchObject({ kind: "keys", ok: true });
    expect(ok.data.facts).toHaveLength(2);
    // The source changes: the fact no longer checks out.
    const readme = join(store, "snapshots/service-a/config.json");
    await writeFile(readme, (await readFile(readme, "utf8")).replace("8787", "9000"));
    const bad = await call(client, "silica_verify", { keys: [`${A}#port`, `${A}#nope`] });
    const parsed = VerifyOutput.parse(bad.data);
    expect(parsed.ok).toBe(false);
    expect(parsed.unknown).toEqual([`${A}#nope`]);
    expect(parsed.facts?.[0]).toMatchObject({ ok: false, verdict: { problem: "drifted" } });
  });

  it("silica_verify checks a value against its source without storing anything", async () => {
    const { client, store } = await connect("recipe");
    const before = await readFile(join(store, `${A}.md`), "utf8");
    const source = { kind: "file", path: "snapshots/service-a/README.markdown" };
    const yes = await call(client, "silica_verify", { fact: { value: "npm run build", source } });
    expect(VerifyOutput.parse(yes.data)).toMatchObject({
      kind: "claim",
      ok: true,
      claim: { outcome: "supported", mode: "derived" },
    });
    const no = await call(client, "silica_verify", {
      fact: { value: "The server listens on port 9999.", source },
    });
    expect(VerifyOutput.parse(no.data)).toMatchObject({
      ok: false,
      claim: { outcome: "unsupported", reason: "not-in-source" },
    });
    expect(await readFile(join(store, `${A}.md`), "utf8")).toBe(before);
  });

  it("silica_verify needs exactly one of keys or fact", async () => {
    const { client } = await connect();
    expect((await call(client, "silica_verify", {})).result.isError).toBe(true);
    const both = await call(client, "silica_verify", {
      keys: [`${A}#port`],
      fact: { value: "x", source: { kind: "attested" } },
    });
    expect(both.result.isError).toBe(true);
  });

  it("silica_submit proposes a supported value and rejects an unsupported one", async () => {
    const { client } = await connect("recipe");
    const source = { kind: "file", path: "snapshots/service-a/README.markdown" };
    const ok = await call(client, "silica_submit", {
      target: A,
      title: "Build command copy",
      value: "npm run build",
      source,
    });
    expect(SubmitOutput.parse(ok.data)).toMatchObject({
      outcome: "accepted",
      mode: "derived",
      key: `${A}#build-command-copy`,
      storeUpdate: { status: "recipe" },
    });
    const bad = await call(client, "silica_submit", {
      target: A,
      title: "Wrong",
      value: "The server listens on port 9999.",
      source,
    });
    expect(SubmitOutput.parse(bad.data)).toMatchObject({
      outcome: "rejected",
      reason: "not-in-source",
    });
    expect(bad.data.missingTerms).toEqual(
      expect.arrayContaining([expect.stringContaining("9999")]),
    );
  });

  it("silica_submit refuses a source off the allowlist without fetching it", async () => {
    const { client } = await connect("recipe");
    const r = await call(client, "silica_submit", {
      target: A,
      value: "x",
      source: { kind: "http", url: "https://evil.example.net/a" },
    });
    expect(SubmitOutput.parse(r.data)).toMatchObject({
      outcome: "refused",
      reason: "source-not-allowed",
    });
  });

  it("silica_submit does not take a contributor from its input", async () => {
    const { client } = await connect("recipe");
    const r = await call(client, "silica_submit", {
      target: A,
      title: "Build command copy",
      value: "npm run build",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
      contributor: "mallory",
    });
    // The schema has no such field: an unknown argument is ignored, never used as a label.
    expect(JSON.stringify(r.data)).not.toContain("mallory");
  });

  it("silica_submit passes the transport's label as the contributor", async () => {
    const labels: Array<string | undefined> = [];
    const { client, engine } = await connect("recipe", {
      contributor: () => {
        labels.push("alice");
        return "alice";
      },
    });
    const seen: Array<string | undefined> = [];
    const submit = engine.submit.bind(engine);
    engine.submit = async (request) => {
      seen.push(request.contributor);
      return submit(request);
    };
    await call(client, "silica_submit", {
      target: A,
      title: "Build command copy",
      value: "npm run build",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
    });
    expect(seen).toEqual(["alice"]);
    expect(labels.length).toBeGreaterThan(0);
  });

  it("credits the local person on what they submit, never on a lookup, and a transport label first", async () => {
    const { client, engine } = await connect("recipe", { person: "alex" });
    const submitted: Array<string | undefined> = [];
    const looked: Array<string | undefined> = [];
    const submit = engine.submit.bind(engine);
    engine.submit = async (request) => {
      submitted.push(request.contributor);
      return submit(request);
    };
    const lookupAny = engine.lookupAny.bind(engine);
    engine.lookupAny = async (request) => {
      looked.push(request.contributor);
      return lookupAny(request);
    };
    await call(client, "silica_lookup", { query: "service-a port" });
    await call(client, "silica_submit", {
      target: A,
      value: "npm run build",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
    });
    expect(looked).toEqual([undefined]);
    expect(submitted).toEqual(["alex"]);
    const both = await connect("recipe", { person: "alex", contributor: () => "team-a" });
    const seen: Array<string | undefined> = [];
    const inner = both.engine.submit.bind(both.engine);
    both.engine.submit = async (request) => {
      seen.push(request.contributor);
      return inner(request);
    };
    await call(both.client, "silica_submit", {
      target: A,
      value: "npm run build",
      source: { kind: "file", path: "snapshots/service-a/README.markdown" },
    });
    expect(seen).toEqual(["team-a"]);
  });

  it("silica_submit passes an attestation's ref and said to the gate", async () => {
    const { client, engine } = await connect("recipe", { contributor: () => "alex" });
    const seen: unknown[] = [];
    const submit = engine.submit.bind(engine);
    engine.submit = async (request) => {
      seen.push({ ref: request.ref, said: request.said });
      return submit(request);
    };
    const tools = await client.listTools();
    const schema = tools.tools.find((t) => t.name === "silica_submit")?.inputSchema;
    expect(Object.keys(schema?.properties ?? {})).toEqual(expect.arrayContaining(["ref", "said"]));
    const r = await call(client, "silica_submit", {
      target: A,
      title: "Build server",
      value: "The build server is in the second rack.",
      source: { kind: "attested" },
      attestExpires: "2027-01-01",
      ref: "chat://team-notes/42",
      said: "It moved in March.",
    });
    expect(seen).toEqual([{ ref: "chat://team-notes/42", said: "It moved in March." }]);
    // The fixture store does not take attested submissions.
    expect(SubmitOutput.parse(r.data)).toMatchObject({ reason: "attested-not-permitted" });
    const long = await call(client, "silica_submit", {
      target: A,
      value: "x",
      source: { kind: "attested" },
      ref: "x".repeat(501),
    });
    expect(long.result.isError).toBe(true);
  });

  it("silica_status describes the stores without local paths", async () => {
    const { client, engine, store } = await connect("recipe");
    await call(client, "silica_lookup", { query: "zebra migration patterns" });
    await engine.settled();
    const { data, text } = await call(client, "silica_status");
    const parsed = StatusOutput.parse(data);
    expect(parsed.stores[0]).toMatchObject({
      id: "main",
      state: "available",
      write: { mode: "recipe", allowed: true },
      attestations: { attested: 1, lapsing: 0, lapsed: 0 },
    });
    expect(text).toContain(", 1 attested fact, 0 lapsing within 30 days, 0 lapsed");
    expect(parsed.lookups.notCovered).toBe(1);
    expect(text).not.toContain(store);
    expect(text).not.toContain(root);
  });

  it("keeps no session state: the same call twice gives the same answer", async () => {
    const { client } = await connect();
    const first = await call(client, "silica_lookup", { query: "service-a port" });
    const second = await call(client, "silica_lookup", { query: "service-a port" });
    const strip = (d: Structured) =>
      JSON.stringify(d, (k, v) => (k === "cached" || k === "checkedAt" ? undefined : v));
    expect(strip(second.data)).toBe(strip(first.data));
  });

  it("serves two clients that connect separately, each from nothing", async () => {
    const { engine } = await connect();
    const server = await createSilicaServer(engine);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const other = new Client({ name: "second", version: "0.0.0" });
    await other.connect(a);
    closers.push(() => other.close());
    expect((await call(other, "silica_status")).data.stores).toHaveLength(1);
  });
});

describe("result size", () => {
  it("cuts a long answer to the limit and says what was left out", async () => {
    const { client } = await connect("disabled", { maxOutput: 2_000 });
    const { data, text } = await call(client, "silica_lookup", { query: "service-a", limit: 25 });
    expect(text.length).toBeLessThanOrEqual(2_000);
    const parsed = LookupOutput.parse(data);
    expect(parsed.truncated?.note).toContain("too long");
    expect(JSON.parse(text)).toEqual(data);
  });

  it("refuses a limit too small to hold its own notes", async () => {
    const { engine } = await connect();
    await expect(createSilicaServer(engine, { maxOutput: 100 })).rejects.toThrow(RangeError);
  });

  describe("fitLookup", () => {
    const verdict = {
      level: "re-derived",
      verified: true,
      checkedAt: "x",
      cached: false,
      detail: "d",
    };
    const answer = (facts: number, queries: Array<{ query: string; keys: string[] }>) => ({
      coverage: "covered" as const,
      summary: "s",
      stores: [{ id: "main", revision: "r", coverage: "covered" as const, facts }],
      facts: Array.from({ length: facts }, (_, i) => ({
        store: "main",
        key: `c#f${i}`,
        title: "t",
        value: "v".repeat(300),
        verdict,
      })),
      gaps: [],
      queries: queries.map((q) => ({ store: "main", ...q })),
      capabilities: { llm: false, write: "disabled" },
    });

    it("keeps each search's keys to the facts the cut answer still holds", () => {
      const keys = (from: number) => Array.from({ length: 5 }, (_, i) => `c#f${from + i}`);
      const output = answer(10, [
        { query: "a", keys: keys(0) },
        { query: "b", keys: keys(5) },
      ]) as never;
      const fitted = fitLookup(output, 2_000);
      expect(fitted.text.length).toBeLessThanOrEqual(2_000);
      const held = new Set<string>(fitted.output.facts.map((f) => f.key));
      expect(held.size).toBeLessThan(10);
      for (const q of fitted.output.queries ?? []) {
        expect(q.keys.every((k) => held.has(k))).toBe(true);
      }
      expect(JSON.parse(fitted.text)).toEqual(fitted.output);
    });

    it("cuts long searches like any list, so the answer fits", () => {
      const output = answer(
        0,
        Array.from({ length: 8 }, (_, i) => ({ query: `${i}`.repeat(1_000), keys: [] })),
      ) as never;
      const fitted = fitLookup(output, 2_000);
      expect(fitted.text.length).toBeLessThanOrEqual(2_000);
      const { truncated } = fitted.output as { truncated?: { omitted: Record<string, number> } };
      expect(truncated?.omitted.queries).toBeGreaterThan(0);
    });

    it("leaves an answer that fits as it is", () => {
      const output = answer(1, [{ query: "a", keys: ["c#f0"] }]) as never;
      expect(fitLookup(output, 32_000).output).toBe(output);
    });
  });

  it("fit drops list entries from the end, then cuts the summary, and always fits", () => {
    const output = {
      summary: "s".repeat(5_000),
      facts: Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, value: "v".repeat(300) })),
    };
    const dropped = fit(output, { max: 2_500, lists: ["facts"] });
    expect(dropped.text.length).toBeLessThanOrEqual(2_500);
    const facts = (dropped.output as { facts: Array<{ key: string }> }).facts;
    expect(facts.map((f) => f.key)).toEqual(facts.map((_, i) => `k${i}`));
    expect(
      (dropped.output as unknown as { truncated: { omitted: Record<string, number> } }).truncated
        .omitted.facts,
    ).toBe(10 - facts.length);
    const cut = fit(output, { max: 2_000, lists: ["facts"] });
    expect(cut.text.length).toBeLessThanOrEqual(2_000);
    expect(JSON.parse(cut.text)).toEqual(cut.output);
    const submitted = fit(
      {
        store: "s",
        outcome: "accepted",
        detail: "d".repeat(5_000),
        storeUpdate: { status: "recipe", recipe: [{ op: "x", content: "c".repeat(5_000) }] },
      },
      { max: 2_000, lists: ["missingTerms"] },
    );
    expect(submitted.text.length).toBeLessThanOrEqual(2_000);
    expect(JSON.parse(submitted.text)).toEqual(submitted.output);
    expect(fit({ summary: "short" }, { max: 2_000, lists: [] }).output).toEqual({
      summary: "short",
    });
  });
});
