# Putting Silica's checks behind a store you already have

You may already have a knowledge store: a wiki, a notes vault, a vector index, a folder of
documents. Silica can check what comes out of it without replacing it. There are three ways in,
from least to most work.

## 1. Check a value inline, over MCP

If your agent already finds an answer somewhere, it can ask Silica whether the source it cites
supports it, before relying on it. No store is needed:

```json
{
  "tool": "silica_verify",
  "arguments": {
    "fact": {
      "value": "The service listens on port 8787.",
      "source": { "kind": "http", "url": "https://docs.example.com/service" },
      "extract": { "kind": "md-section", "heading": "Running locally" }
    }
  }
}
```

Silica fetches the source itself, under the allowlist of a store or deployment (a source that is
not on it is never fetched), and answers whether the extracted text supports the value, and which
terms it lacks. Nothing is stored. The result is a term check, not a judgement of meaning: read
[limitations.md](limitations.md) for what that does and does not show. Setup is in [mcp.md](mcp.md).

## 2. Use an Obsidian vault as the store

A vault of notes can be a Silica store without changing the notes; Silica's facts, source recipes
and pins live in one sidecar file. See [obsidian.md](obsidian.md).

## 3. Write a store adapter

For any other format, implement `StoreAdapter` from `@castellotti/core`, the one interface between the
verifier and a store. Silica's own OKF and Obsidian readers are implementations of it
(`@castellotti/store-okf`, `@castellotti/store-obsidian`).

```ts
interface StoreAdapter {
  readonly id: string;
  /** Ranked and deterministic. */
  search(query: string, limit: number): Promise<FactHit[]>;
  getFact(key: FactKey): Promise<Fact | undefined>;
  listFacts(filter?: { concept?: string }): AsyncIterable<Fact>;
  /** The store's commit id (or a content hash for non-git directories). */
  revision(): Promise<string>;
  /** Pure edit computation; no git. */
  applyChange(change: ChangeSet): Promise<FileEdit[]>;
  applyChanges(changes: readonly ChangeSet[]): Promise<FileEdit[]>;
}
```

The rules an adapter keeps:

- **Read-only by default.** `search`, `getFact` and `listFacts` change nothing. `applyChange` only
  _computes_ the file edits (`{ path, previous, next }`); writing them, committing and opening a
  pull request belong to a writer (`@castellotti/writers`), which Silica runs under the store's
  `write` policy.
- **Deterministic.** The same store revision and query give the same ranked answer: no model, no
  clock, no network.
- **A fact is data, not text to trust.** A `Fact` carries its `value`, the source recipe, the
  extractor, the mode and the pin. The adapter reports what the store says; the verifier decides
  what that is worth.
- **A pure edit.** `applyChange` returns the minimal edit of the files a change touches and
  nothing else, so the file's other content stays as it was.

### Verifying a fact from code

The verifier is a function. It needs the fact, a fetcher for each kind of source, a clock and a
deadline, and it never throws: anything unexpected becomes `unverified`.

```ts
import { verifyFact, buildPin, type Fact, type Fetcher } from "@castellotti/core";

const verdict = await verifyFact(
  fact, // a Fact, from your adapter
  {
    store: "my-store",
    storeRevision: "r1",
    sources: {
      allow: [{ kind: "http", host: "docs.example.com" }],
      maxAge: { file: 0, git: 300_000, http: 900_000 },
      allowRegexExtractor: false,
    },
    fetchers: { http: myFetcher }, // a Fetcher: probe(recipe) and fetch(recipe)
    clock: { now: () => new Date() },
  },
  { expiresAt: Date.now() + 30_000 },
);
// verdict.level is one of: re-derived, unchanged, terms-present, attested, unverified
```

`@castellotti/fetchers` provides fetchers for local files, git repositories over https and web pages,
with the allowlist, size limits and address checks the service relies on. The
[benchmark code](../bench/run.ts) is a complete small example that scores the verifier with an
in-memory fetcher.

## Clients that hold a conversation

An application may put a conversation in front of Silica: a person asks, the application plans
searches, looks them up, writes an answer with its own model, and the person replies, corrects or
adds something. Silica stays out of the conversation. It calls no model, so everything that needs
one belongs to the client:

- the history of the conversation, and which model answers;
- planning searches from a question (other phrasings, the key terms, the parts of the store to look
  in);
- writing the answer from the facts Silica returns;
- deciding what a person meant, and asking them to confirm it before anything is stored.

What to ask Silica for:

- **One lookup per question.** Give every search a question needs as `queries` in one
  `silica_lookup` call, rather than one call per search: they share one read of the store and one
  deadline, and each fact comes back once, labelled with the search that found it (see "Several
  searches in one call" in [mcp.md](mcp.md)). Add `within` to keep the lookup inside the parts of the
  store the conversation is about.
- **Re-check, do not search again, on a follow-up.** Facts carried from an earlier turn into a
  follow-up can be re-checked against their sources with `silica_verify { keys, store }`, using the
  keys and store labels the lookup gave (one call per store). A new search is for a new question.
- **The same facts for every answer.** To answer again with another model, or to compare models,
  hand each the same checked facts from the one lookup instead of looking up again, so the answers
  differ only in how they were written.

How to show what Silica said:

- Cite each fact by its key (`concept#fact`, with its store when there are several), so a reader or
  a later turn can find and re-check it.
- Show each fact's level, not a single "verified" mark. `re-derived` and `unchanged` were checked
  against the source on this call (or come from the verification cache, which the verdict says);
  `terms-present` and `unverified` are not verified: the check found the source changed or could not
  confirm the value, or no check could run (the verdict's `problem` says which); `attested` means
  someone vouched for it until a date, and it was never checked against a source. Never present an
  attested fact as verified.
- When `coverage` is `not-covered`, say that the store does not cover the question, and follow the
  `research` directive if one is given, rather than answering from the model alone without saying
  so.

### Teaching

A person's correction or addition ("treat X as Y", "Z was retired in March") becomes an
**attested** submission:

1. **Draft** the statement: one fact, in plain words, close to what the person said.
2. **Confirm** it with the person: show the wording, and where it will go, and submit only once they
   agree. A person's word is only worth recording as theirs if it is what they meant.
3. **Submit** it with `silica_submit`: the source `{ kind: "attested" }`, the confirmed value,
   `ref` for where they said it (a link or reference to the conversation, never fetched), `said`
   for their own words when the value tidies them, `attestExpires` (the date until which it holds,
   unless the store sets a default), and where it goes: the fact key it corrects, an existing
   concept it adds a fact to, the `gapId` of a gap, or, in a store with a notes folder
   (`teach.folder`, [authoring.md](authoring.md)), a `title` for a new note.

It goes through the same submit gate as any other submission and is proposed by the store's writer
like any change. If the person names a source that says the same, submit it with that source
instead: it is then checked, and does not lapse.

A store takes it only when it allows it (`sources.allowAttestedSubmissions`) and credits
contributors (`write.attribution: credit`), and only from a labelled caller: a static token's label
or the OAuth subject on the network service, or, for a local harness, the label the person set for
themselves (`silica mcp --stdio --as`, the Claude Code plugin's `person` setting, Pi's `as`). The
attestation is recorded under that label, as `human:<label>`. To credit each person, have each call with their own token or identity;
with one shared token, every attestation is credited to that token. Once the change is in the store
(merged, or applied by the client under `recipe`), a lookup shows the fact as `attested` until the
date passes, and as unverified (`expired`) after it. Never present an attested fact as checked: say
it is a person's word, whose, and until when. When a lookup marks it as lapsing soon, ask the
person whether it still holds, and submit it again with a later date if it does.

Where the fact is about a repository the deployment lists under `upstream.repos`, the agent may
also offer to **propose** it there with `silica_propose`, so the repository's own docs say it: draft
the section's text, show the person the text and the repository, and propose it only once they
agree ([upstream.md](upstream.md)). After that change is merged, **promote** the fact with
`silica_promote`: Silica reads the file itself and, if it holds the value, proposes the store change
that checks the fact against the file instead of the person's word; once that is in the store, the
fact no longer lapses. If the store's `sources.allow` or the deployment's `egress.allow` does not
allow the source, the answer says which, and names the rule that would allow it where there is one;
a person adds it ([upstream.md](upstream.md#promotion)).

A client that **rebuilds its store from its own records** must keep what people taught in those
records, and render it into the store as attested facts, or the next rebuild loses it. With
`write.mode: recipe` Silica does not change the store itself: it returns the change it would make,
and the client can persist it in its own records and render it from there. The same goes for a
promotion: record the fact as checked against its source, without the attestation, or the next
rebuild brings the person's word back.

## What to keep in mind

- Silica never returns a fact as verified unless a check ran on that call; a cached verdict is
  labelled as cached.
- Your store's own access rules still apply. Silica does not widen who can read a store, and an
  adapter should not expose paths or contents the caller could not read directly.
- Test an adapter with the verifier's failure cases, not only its successes: a missing source, an
  extractor that finds nothing, a source that moved. Each must end as `unverified`, never as a
  verified level.
