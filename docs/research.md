# Research

Silica itself never calls a language model. When a lookup finds that the store lacks an answer, it
records a **gap** (normalised search terms, a count and dates, nothing more) and tells the caller
to look into it. Research is an optional, replaceable step that does the looking for a store, so
gaps close without a person asking: an adapter proposes findings, and **every finding goes through
the same gate as `silica submit`**. Silica fetches the cited source itself, checks the value
against it, and writes only what the source supports. Nothing an adapter says reaches a store any
other way.

## Turning it on

```yaml
# silica.config.yaml
research:
  adapter: none # none | harness | chat
```

With `none` (the default) there is no research: `silica research run` says so and does nothing, and
lookups only record gaps. The `harness` and `chat` adapters arrive in later releases; the command
and the gate described here do not depend on which adapter is used.

## What an adapter is given and may return

A **brief**: the store id, the gap's id and terms, the concept (and fact) it is about, the titles of
nearby concepts, the store's allowed sources, a fixed directive, and the JSON schema of the answer.
It returns **findings**: `{ value, source, extract? }`, where `source` is a git or web source (never
an attestation). An answer that is not valid is refused whole and counts as a failed attempt.

## `silica research run`

```sh
silica research run [--store <id>] [--limit <n>] [--deadline <ms>]
```

Works through the store's open gaps, most asked first (default 10 gaps, 5 minutes each):

1. The gap is marked in progress and the adapter is asked.
2. Each finding is sent through the gate. The first the gate accepts is proposed to the store
   through its writer (a pull request, a recipe, a local commit: whatever the store's `write`
   settings say), and the gap becomes `resolved` once it is proposed, or stays `in-progress` while a
   queued change waits.
3. A finding the gate refuses writes nothing, and the gap goes back to `open`. After 3 runs without
   an accepted finding the gap is `abandoned`; a lookup that asks for it again opens it afresh.
4. A finding that cites a host the store's allowlist does not include is refused before any fetch,
   and the gap becomes `needs-allowlist`, with the host name. `silica gaps list --status
   needs-allowlist` shows them. Research never changes an allowlist: a person decides whether to
   extend `sources.allow` in `.silica/config.yaml`, by an ordinary pull request.

A gap that names no concept (nothing in the store matched the question) is skipped: there is
nowhere to put a value. A store that cannot be written to now (`write.mode: disabled`) is not
researched at all.

## Inline research

A store with `research: { inline: true }` in its `.silica/config.yaml` and an adapter configured
researches a gap during the lookup itself, within what is left of the lookup's deadline. A finding
the gate accepts comes back in the answer as a fact (with the level the gate gave it and its store
update); when none does, the caller gets the usual research directive.
