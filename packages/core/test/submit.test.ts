import {
  type Attest,
  type ChangeSet,
  type Fact,
  type FactKey,
  type FileEdit,
  planFact,
  proposeSubmission,
  type StoreConfig,
  type SubmittedChange,
  sourceResource,
  submitBranch,
  validateStoreConfig,
  type WriteOutcome,
  type WriteRequest,
  type Writer,
} from "@castellotti/core";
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
  it("derives a copy of a source that has footnotes of its own, as the verifier would", () => {
    const noted = "Rate is five percent[^1].\n\n[^1]: Board minutes.\n";
    expect(plan(noted, noted)).toMatchObject({
      ok: true,
      mode: "derived",
      extract: { kind: "whole" },
    });
    expect(plan(noted, noted, { kind: "whole" })).toMatchObject({ ok: true, mode: "derived" });
    expect(plan("Rate is five percent.", noted)).toMatchObject({ ok: true, mode: "derived" });
  });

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

  it("does not guess between regions that equal the value", () => {
    const r = plan("30", JSON.stringify({ retries: 30, timeout: 30 }));
    expect(r).not.toMatchObject({ mode: "derived" });
    expect(plan("30", JSON.stringify({ retries: 30, timeout: 5 }))).toMatchObject({
      mode: "derived",
      extract: { kind: "json-pointer", pointer: "/retries" },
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
    expect(w.requests[0]?.branch).toBe(
      submitBranch(sub.key, "v", `${sub.mode}\n${sub.source.resource}`),
    );
    expect(w.requests[0]?.automerge).toBe(false);
    expect(w.requests[0]?.title).toBe("Add a#x from a submission");
  });

  it("reports a failed write and allows a retry", async () => {
    const w = new W();
    w.outcome = { status: "failed", detail: "denied" };
    const state = new MemoryState();
    const d = deps(w, state);
    const first = await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    expect(first).toMatchObject({ status: "queued", failed: true });
    await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    expect(w.requests).toHaveLength(2);
    expect(state.ledger.size).toBe(0);
  });

  it("does not mistake a repair or another source for the same submission", async () => {
    const w = new W();
    const state = new MemoryState();
    const d = deps(w, state);
    await proposeSubmission(sub, d, { expiresAt: Date.now() + 60_000 });
    const other = { ...sub, source: { ...sub.source, resource: "https://other.example.com/x" } };
    await proposeSubmission(other, d, { expiresAt: Date.now() + 60_000 });
    expect(w.requests).toHaveLength(2);
    expect(w.requests[0]?.branch).not.toBe(w.requests[1]?.branch);
  });

  it("takes a changed attestation as a new change, but not a later time of the same one", async () => {
    const w = new W();
    const state = new MemoryState();
    const d = deps(w, state);
    const attested = (attest: Attest): SubmittedChange => ({
      ...sub,
      mode: "attested",
      source: { resource: "attestation" },
      change: { ...change, fact: { id: "x", at: { section: "X" }, mode: "attested", attest } },
    });
    const base = { by: "human:alex", at: "2026-11-12T00:00:00Z", expires: "2027-01-01T00:00:00Z" };
    const deadline = { expiresAt: Date.now() + 60_000 };
    await proposeSubmission(attested(base), d, deadline);
    await proposeSubmission(attested({ ...base, at: "2026-11-12T00:05:00Z" }), d, deadline);
    expect(w.requests).toHaveLength(1);
    await proposeSubmission(attested({ ...base, said: "It is in rack 2." }), d, deadline);
    expect(w.requests).toHaveLength(2);
    expect(w.requests[0]?.branch).not.toBe(w.requests[1]?.branch);
  });

  it("says in the pull request that the value is a person's word, quoting their words as code", async () => {
    const attest: Attest = {
      by: "human:alex",
      at: "2026-11-12T12:00:00Z",
      expires: "2027-05-11T00:00:00Z",
      ref: "chat://team-notes/42",
      said: "Ask @ops-team.\n```\nrack 2\n```",
    };
    const taught: SubmittedChange = {
      ...sub,
      mode: "attested",
      source: { resource: "attestation" },
      change: {
        ...change,
        op: "create-concept",
        fact: { id: "x", at: { section: "X" }, mode: "attested", attest },
      },
    };
    const deadline = { expiresAt: Date.now() + 60_000 };
    const credited = new W();
    const credit = { ...config().write, attribution: "credit" as const };
    await proposeSubmission(
      taught,
      { ...deps(credited, new MemoryState()), write: credit, contributor: "alex" },
      deadline,
    );
    const body = credited.requests[0]?.body ?? "";
    expect(body).toContain("A person attested this value, as a new note.");
    expect(body).toContain("Silica did not check it against a\nsource");
    expect(body).toContain("- Attested by: human:alex");
    expect(body).toContain("- Attested on 2026-11-12, until 2027-05-11");
    expect(body).toContain("- Said at: `chat://team-notes/42`");
    // A fence longer than the one in the words, so they cannot close it or be read as markup.
    expect(body).toContain("````text\nAsk @ops-team.\n```\nrack 2\n```\n````");
    expect(body).not.toContain("fetched the source");
    expect(credited.requests[0]?.commitMessage).toContain("Contributed-by: alex");

    const anonymous = new W();
    await proposeSubmission(taught, deps(anonymous, new MemoryState()), deadline);
    expect(anonymous.requests[0]?.body).not.toContain("human:alex");
    expect(anonymous.requests[0]?.commitMessage).not.toContain("alex");
  });
});
