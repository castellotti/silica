import {
  type ChangeSet,
  type Drift,
  type Fact,
  type FactHit,
  type FactKey,
  type FileEdit,
  type LookupDeps,
  lookup,
  repairBranch,
  repairChange,
  type SearchFilter,
  type StoreAdapter,
  type StoreConfig,
  validateStoreConfig,
  type WriteOutcome,
  type WriteRequest,
  type Writer,
  withinMatcher,
} from "@castellotti/core";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeFetcher, MemoryState, TestClock } from "./helpers.ts";

const URL_A = "https://docs.example.com/shared";
const deadline = () => ({ expiresAt: Date.parse("2026-11-12T18:00:00Z") });

function config(write: Record<string, unknown> = {}): StoreConfig {
  const v = validateStoreConfig({
    sources: { allow: [{ kind: "http", host: "docs.example.com" }] },
    write,
  });
  if (!v.ok) throw new Error("bad config");
  return v.value;
}

function fact(concept: string, id: string, over: Partial<Fact> = {}): Fact {
  return {
    key: `${concept}#${id}` as FactKey,
    concept,
    id,
    title: concept,
    at: { field: id },
    state: "present",
    value: "8080",
    source: { kind: "http", url: URL_A },
    sourceId: "docs",
    mode: "derived",
    extract: { kind: "whole" },
    ...over,
  };
}

class FakeStore implements StoreAdapter {
  readonly id = "main";
  facts = new Map<string, Fact>();
  refuse = false;
  appliedBatches: ChangeSet[][] = [];
  async search(_query: string, _limit: number, filter?: SearchFilter): Promise<FactHit[]> {
    const inScope = filter?.within ? withinMatcher(filter.within) : () => true;
    return [...this.facts.entries()]
      .filter(([, fact]) => inScope(fact.concept))
      .map(([key], i) => ({ key: key as FactKey, score: 10 - i }));
  }
  async getFact(key: FactKey) {
    return this.facts.get(key);
  }
  async *listFacts() {
    yield* this.facts.values();
  }
  async revision() {
    return "0123456789abcdef0123456789abcdef01234567";
  }
  async applyChange(change: ChangeSet) {
    return this.applyChanges([change]);
  }
  async applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]> {
    if (this.refuse) throw new Error("no locus");
    this.appliedBatches.push([...changes]);
    return changes.map((c) => ({ path: `${c.concept}.md`, previous: "old", next: c.value }));
  }
}

class FakeWriter implements Writer {
  readonly kind = "github" as const;
  requests: WriteRequest[] = [];
  outcome: WriteOutcome = {
    status: "pr-opened",
    url: "https://example.com/pr/1",
    detail: "opened",
  };
  async propose(req: WriteRequest): Promise<WriteOutcome> {
    this.requests.push(req);
    return this.outcome;
  }
}

let store: FakeStore;
let state: MemoryState;
let http: FakeFetcher;
let writer: FakeWriter;
let clock: TestClock;
let deps: LookupDeps;

beforeEach(() => {
  store = new FakeStore();
  state = new MemoryState();
  http = new FakeFetcher("http", "9090");
  writer = new FakeWriter();
  clock = new TestClock();
  deps = {
    store: { adapter: store, config: config(), fetchers: { http } },
    state,
    clock,
    capabilities: { llm: false, write: "bot" },
    repair: { writer, ledger: state },
  };
});

function serve(...facts: Fact[]) {
  for (const f of facts) store.facts.set(f.key, f);
}

describe("repair of drifted facts", () => {
  it("answers with the live value and proposes one change set for a drifted fact", async () => {
    serve(fact("a", "port"));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(result.facts[0]).toMatchObject({
      value: "9090",
      verdict: { level: "re-derived", verified: true },
      storeUpdate: { status: "pr-opened", url: "https://example.com/pr/1" },
    });
    expect(writer.requests).toHaveLength(1);
    const req = writer.requests[0] as WriteRequest;
    expect(req.changes).toHaveLength(1);
    expect(req.changes[0]).toMatchObject({
      store: "main",
      concept: "a",
      op: "update-fact",
      value: "9090",
      fact: { id: "port", mode: "derived" },
      stamp: { by: "process:silica", verified: true },
    });
    expect(req.branch).toMatch(/^silica\/a-port-[0-9a-f]{8}$/);
    expect(req.title).toBe("Update a#port from its source");
    expect(req.body).toContain("a#port");
  });

  it("does not propose a second change when the lookup is repeated", async () => {
    serve(fact("a", "port"));
    await lookup({ query: "port" }, deps, deadline());
    const again = await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(1);
    expect(again.facts[0]?.storeUpdate).toMatchObject({
      status: "pr-opened",
      url: "https://example.com/pr/1",
    });
  });

  it("does not retry a failed write within the ledger window, then does", async () => {
    writer.outcome = { status: "failed", detail: "permission denied" };
    serve(fact("a", "port"));
    const first = await lookup({ query: "port" }, deps, deadline());
    expect(first.facts[0]?.storeUpdate?.status).toBe("queued");
    clock.ms += 30 * 60 * 1000;
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(1);
    clock.ms += 31 * 60 * 1000;
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(2);
  });

  it("proposes again when the source value changes again", async () => {
    serve(fact("a", "port"));
    await lookup({ query: "port" }, deps, deadline());
    http.text = "7070";
    http.rev = "r2";
    clock.ms += 20 * 60 * 1000; // the cached verdict has expired
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(2);
    expect(writer.requests[0]?.branch).not.toBe(writer.requests[1]?.branch);
  });

  it("groups the facts one source change drifted into one request", async () => {
    serve(fact("a", "port"), fact("b", "port"), fact("c", "port"));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(1);
    const req = writer.requests[0] as WriteRequest;
    expect(req.changes.map((c) => c.concept)).toEqual(["a", "b", "c"]);
    expect(req.title).toBe(`Update 3 facts from ${URL_A}`);
    expect(store.appliedBatches).toHaveLength(1);
    expect(result.facts.map((f) => f.storeUpdate?.url)).toEqual([
      "https://example.com/pr/1",
      "https://example.com/pr/1",
      "https://example.com/pr/1",
    ]);
  });

  it("gives the same branch whichever order the facts come in", () => {
    const at = new Date("2026-11-12T12:00:00Z");
    const drift = (concept: string) => ({
      fact: fact(concept, "port"),
      liveValue: "9090",
      source: { id: "docs", resource: URL_A },
    });
    const one = repairBranch([drift("a"), drift("b")]);
    expect(repairBranch([drift("b"), drift("a")])).toBe(one);
    expect(repairBranch([drift("a"), drift("c")])).not.toBe(one);
    expect(repairChange("main", drift("a"), config().write, at).value).toBe("9090");
  });

  it("keeps the branches of keys that slug alike apart", () => {
    const at = (key: string): Drift => ({
      fact: { ...fact("a", "port"), key: key as FactKey },
      liveValue: "9090",
      source: { id: "docs", resource: URL_A },
    });
    expect(repairBranch([at("a/b#c")])).not.toBe(repairBranch([at("a-b#c")]));
  });

  it("repairs the facts of different sources in separate requests", async () => {
    serve(fact("a", "port"), fact("b", "port", { sourceId: "other" }));
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests).toHaveLength(2);
  });

  it("reports the update as queued when the store cannot take the change", async () => {
    store.refuse = true;
    serve(fact("a", "port"));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(result.facts[0]).toMatchObject({
      value: "9090",
      storeUpdate: { status: "queued" },
    });
    expect(writer.requests).toHaveLength(0);
  });

  it("reports the update as queued when the writer throws", async () => {
    writer.propose = async () => {
      throw new Error("boom");
    };
    serve(fact("a", "port"));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(result.facts[0]?.storeUpdate?.status).toBe("queued");
  });

  it("never sends text that identifies a person, and fails closed when it would", async () => {
    deps.store.config = config({ attribution: "none" });
    serve(fact("a", "port", { sourceRef: { id: "docs", resource: "mailto:me@example.com" } }));
    const result = await lookup({ query: "port" }, deps, deadline());
    // The resource appears in the pull request text, so the email is refused.
    expect(result.facts[0]?.storeUpdate?.status).toBe("queued");
    expect(writer.requests).toHaveLength(0);
  });

  it("adds a log entry to each change only when the store logs its writes", async () => {
    serve(fact("a", "port"));
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests[0]?.changes[0]?.log).toBeUndefined();

    state.ledger.clear();
    deps.store.config = config({ log: true });
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests[1]?.changes[0]?.log).toEqual({
      kind: "Update",
      text: "Re-derived a#port from its source.",
    });
  });

  it("leaves a fact that did not drift alone", async () => {
    http.text = "8080";
    serve(fact("a", "port"));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(result.facts[0]?.storeUpdate).toBeUndefined();
    expect(writer.requests).toHaveLength(0);
  });
});

describe("self-check and credit", () => {
  it("puts a self-report in the pull request body, marked as the proposer's", async () => {
    serve(fact("a", "port"));
    await lookup({ query: "port" }, deps, deadline());
    const body = writer.requests[0]?.body ?? "";
    expect(body).toContain("Self-report by the proposer (not the independent check):");
    expect(body).toContain("- a#port: level re-derived, read from the source at");
    expect(body).toContain("Auto-merge was requested");
    expect(writer.requests[0]?.automerge).toBe(true);
  });

  it("does not request auto-merge when the store says never", async () => {
    deps.store.config = config({ automerge: "never" });
    serve(fact("a", "port"));
    await lookup({ query: "port" }, deps, deadline());
    expect(writer.requests[0]?.automerge).toBe(false);
    expect(writer.requests[0]?.body).toContain("Auto-merge was not requested.");
  });

  it("credits the caller only where the store credits and a bot writes", async () => {
    deps.store.config = config({ attribution: "credit" });
    deps.repair = { writer, ledger: state, credit: true };
    serve(fact("a", "port"));
    await lookup({ query: "port", contributor: "team-x" }, deps, deadline());
    expect(writer.requests[0]?.commitMessage).toContain("\nContributed-by: team-x\n");
  });

  it("leaves a contributor out when credit is off, and when the label is not a plain word", async () => {
    deps.store.config = config({ attribution: "credit" });
    serve(fact("a", "port"));
    await lookup({ query: "port", contributor: "team-x" }, deps, deadline());
    expect(writer.requests[0]?.commitMessage).not.toContain("Contributed-by");
    state.ledger.clear();
    deps.repair = { writer, ledger: state, credit: true };
    await lookup({ query: "port", contributor: "x\nSigned-off-by: me" }, deps, deadline());
    expect(writer.requests[1]?.commitMessage).not.toContain("Contributed-by");
    expect(writer.requests[1]?.commitMessage).not.toContain("Signed-off-by");
  });
});
