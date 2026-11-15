import {
  type ChangeSet,
  type Fact,
  type FactKey,
  type FileEdit,
  type LedgerEntry,
  planFact,
  proposeSubmission,
  type StoreConfig,
  sourceResource,
  submitBranch,
  validateStoreConfig,
  type WriteOutcome,
  type WriteRequest,
  type Writer,
} from "@silica/core";
import { describe, expect, it } from "vitest";
import { MemoryState, TestClock } from "./helpers.ts";

const NOW = new Date("2026-11-12T12:00:00Z");
const base = {
  key: "a#x" as FactKey,
  concept: "a",
  id: "x",
  title: "A",
  at: { section: "X" },
  state: "present" as const,
  source: { kind: "http" as const, url: "https://docs.example.com/a" },
  sourceId: "docs",
};
const opts = { allowRegex: false };

function plan(value: string, text: string, extract?: Parameters<typeof planFact>[0]["extract"]) {
  return planFact({
    fact: { ...base, value } as Omit<Fact, "mode" | "extract" | "pin" | "unpinned">,
    ...(extract ? { extract } : {}),
    text,
    rev: "r1",
    now: NOW,
    extractOptions: opts,
  });
}

const DOC = [
  "# Guide",
  "",
  "## Install",
  "",
  "```sh",
  "npm install silica",
  "```",
  "",
  "## Limits",
  "",
  "Clients may send 100 requests per minute, with bursts of 20.",
  "",
].join("\n");

describe("planFact", () => {
  it("derives a whole section, a code block and a JSON value, trying extractors itself", () => {
    expect(plan("Clients may send 100 requests per minute, with bursts of 20.", DOC)).toMatchObject(
      {
        ok: true,
        mode: "derived",
        extract: { kind: "md-section", heading: "Limits" },
      },
    );
    expect(plan("npm install silica", DOC)).toMatchObject({
      ok: true,
      mode: "derived",
      extract: { kind: "md-codeblock", heading: "Install", index: 0 },
    });
    expect(plan("8080", JSON.stringify({ server: { port: 8080 } }))).toMatchObject({
      ok: true,
      mode: "derived",
      extract: { kind: "json-pointer", pointer: "/server/port" },
    });
    expect(plan("hello", "hello")).toMatchObject({
      ok: true,
      mode: "derived",
      extract: { kind: "whole" },
    });
  });

  it("pins a paraphrase on the smallest section holding all its terms", () => {
    const r = plan("Each client gets 100 requests per minute and a burst of 20.", DOC);
    expect(r).toMatchObject({
      ok: true,
      mode: "pinned",
      extract: { kind: "md-section", heading: "Limits" },
    });
  });

  it("rejects what the source lacks, naming the terms", () => {
    expect(plan("Clients may send 500 requests per minute.", DOC)).toMatchObject({
      ok: false,
      reason: "not-in-source",
    });
    const missing = (
      plan("Clients may send 500 requests per minute.", DOC) as { missingTerms: string[] }
    ).missingTerms;
    expect(missing.join(" ")).toContain("500");
  });

  it("rejects a value with nothing checkable that is not an exact piece of the source", () => {
    expect(plan("It is fast and nice.", DOC)).toMatchObject({ ok: false, reason: "no-terms" });
  });

  it("reports an extractor that cannot read the source", () => {
    expect(plan("x 1", DOC, { kind: "json-pointer", pointer: "/a" })).toMatchObject({
      ok: false,
      reason: "extract-failed",
    });
  });

  it("uses the given extractor, and falls back to a term check on its region", () => {
    expect(
      plan("npm install silica", DOC, { kind: "md-codeblock", heading: "Install", index: 0 }),
    ).toMatchObject({
      ok: true,
      mode: "derived",
    });
    expect(
      plan("Install with `npm install silica`", DOC, { kind: "md-section", heading: "Install" }),
    ).toMatchObject({ ok: true, mode: "pinned" });
  });

  it("names a source for people", () => {
    expect(
      sourceResource({ kind: "git", repo: "https://h/o/r.git", ref: "v1", path: "a.md" }),
    ).toBe("https://h/o/r.git@v1:a.md");
  });
});

describe("proposeSubmission", () => {
  function config(): StoreConfig {
    const v = validateStoreConfig({
      sources: { allow: [{ kind: "http", host: "docs.example.com" }] },
    });
    if (!v.ok) throw new Error("bad");
    return v.value;
  }
  class W implements Writer {
    readonly kind = "github" as const;
    requests: WriteRequest[] = [];
    outcome: WriteOutcome = { status: "pr-opened", url: "https://example.com/pr/1", detail: "ok" };
    async propose(req: WriteRequest) {
      this.requests.push(req);
      return this.outcome;
    }
  }
  const change = { store: "s", concept: "a", op: "create-fact", value: "v" } as ChangeSet;
  const sub = {
    key: "a#x" as FactKey,
    value: "v",
    change,
    source: { resource: "https://docs.example.com/a", rev: "r1" },
    mode: "derived",
  };
  function deps(writer: Writer, state: MemoryState) {
    const edits: FileEdit[] = [{ path: "a.md", previous: "o", next: "n" }];
    return {
      store: "s",
      adapter: { applyChanges: async () => edits },
      write: config().write,
      writer,
      ledger: state,
      clock: new TestClock(),
    };
  }

  it("proposes once: a resubmission returns what happened the first time", async () => {
    const w = new W();
    const state = new MemoryState();
    const d = deps(w, state);
    const first = await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    const again = await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    expect(first.status).toBe("pr-opened");
    expect(again).toMatchObject({ status: "pr-opened", url: "https://example.com/pr/1" });
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]?.branch).toBe(submitBranch(sub.key, "v"));
    expect(w.requests[0]?.automerge).toBe(false);
    expect(w.requests[0]?.title).toBe("Add a#x from a submission");
  });

  it("does not retry a failed write within the window", async () => {
    const w = new W();
    w.outcome = { status: "failed", detail: "denied" };
    const state = new MemoryState();
    const d = deps(w, state);
    expect((await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 })).status).toBe(
      "queued",
    );
    await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    expect(w.requests).toHaveLength(1);
    const entry = [...state.ledger.values()][0] as LedgerEntry;
    expect(entry.status).toBe("failed");
  });
});
