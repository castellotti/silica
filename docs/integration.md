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

## What to keep in mind

- Silica never returns a fact as verified unless a check ran on that call; a cached verdict is
  labelled as cached.
- Your store's own access rules still apply. Silica does not widen who can read a store, and an
  adapter should not expose paths or contents the caller could not read directly.
- Test an adapter with the verifier's failure cases, not only its successes: a missing source, an
  extractor that finds nothing, a source that moved. Each must end as `unverified`, never as a
  verified level.
