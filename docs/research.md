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
lookups only record gaps. The `harness` and `chat` adapters are described below. The command and the gate described here do
not depend on which adapter is used.

## The `harness` adapter

It runs an agent harness without a person at it, once per gap, and reads findings from what it
prints:

```yaml
research:
  adapter: harness
  harness:
    kind: claude-code # claude-code | command
    command: [claude] # the program and fixed arguments (default for claude-code)
    timeoutMs: 280000 # per run; a gap's own deadline can make it shorter
    maxBudgetUsd: 0.5 # claude-code only: --max-budget-usd
    maxTurns: 12 # claude-code only: --max-turns
```

- `claude-code` runs Claude Code in print mode: `claude -p --output-format json --json-schema <schema>
  --no-session-persistence --tools WebFetch,WebSearch --allowedTools WebFetch,WebSearch
  --permission-mode dontAsk`, with the prompt on standard input. The answer is the result's
  `structured_output`; an `is_error` result, or one without it, fails the attempt. Claude Code
  must already be signed in, or have `ANTHROPIC_API_KEY` (or a cloud provider's credentials) in the
  environment.
- `command` is any program (for example another harness in its print or JSON mode) that reads the
  prompt on standard input and prints one JSON object `{ "findings": [...] }` on standard output.
  Silica adds no arguments.

The prompt is the brief: the directive, the question terms, the fact the answer belongs to, nearby
topics, the allowed sources and the answer's JSON schema. Whatever the harness prints is checked
against that schema and refused whole if it does not fit; it then goes through the gate like any
other finding. The child process:

- starts in a new empty directory, never the store;
- gets the environment of the process **without** `GITHUB_*`, `GH_*`, `GITLAB_*` and `SILICA_*`
  variables and without the variables the deployment names for bearer tokens and GitHub credentials,
  so it holds nothing that could write to a store;
- is stopped (SIGTERM, then SIGKILL) when its time or the gap's deadline runs out, and when it prints
  more than 4 MiB. A non-zero exit, output that is not JSON, and a missing command each fail the
  attempt with a message.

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

## The `chat` adapter

It asks a chat model directly, and runs the tool-use loop itself, so no agent harness is needed:

```yaml
research:
  adapter: chat
  chat:
    api: anthropic # anthropic | openai (any OpenAI-compatible /chat/completions endpoint)
    model: claude-sonnet-5-5
    apiKeyEnv: ANTHROPIC_API_KEY # the variable holding the key; required for anthropic
    # baseUrl: https://llm.example.com/v1   # default: the provider's own
    maxSteps: 8 # most model calls per gap
    maxTokens: 4096 # max_tokens of each call
    maxTotalTokens: 100000 # most tokens (all calls) per gap
    timeoutMs: 180000 # per gap; a gap's own deadline can make it shorter
    search: # optional: offers the model a web_search tool
      url: https://search.example.com/api
      apiKeyEnv: SEARCH_API_KEY
```

The model is offered only Silica's own tools:

- `fetch_source` reads a page (`{kind: http, url}`) or a file in a repository (`{kind: git, repo,
  ref?, path}`) through the same fetchers, allowlists and address checks as everything else.
  Anything off the store's `sources.allow` (or the deployment's `egress.allow`) is refused and the
  model is told so. The text it returns is cut at 20,000 characters and is handed to the model as
  data.
- `web_search` exists only when `search` is set. Silica calls `GET <url>?q=<terms>` (with the key as a
  bearer token if `apiKeyEnv` is set) and expects `{ "results": [{ "title", "url", "snippet" }] }`.
  It only finds URLs; reading one still goes through `fetch_source` and the allowlist. Without a
  search endpoint the adapter still works over the allowlisted sources.

The loop ends when the model answers without calling a tool. Its answer must be the JSON findings
object (bare or in a code fence); anything else, or any finding that is not valid, refuses the whole
answer. It also ends, as a failure, when the model runs out of steps, uses more than
`maxTotalTokens` (checked after each call), is cut off by `maxTokens`, declines, or the time runs
out. The API key and the search key stay in the Silica process; the model never sees them, and the
model has no tool that can write to a store. Findings then go through the submit gate like any other.

With `api: anthropic`, Silica calls `POST <baseUrl>/v1/messages` with `x-api-key` and
`anthropic-version: 2023-06-01`. With `api: openai` it calls `POST <baseUrl>/chat/completions` with
`Authorization: Bearer <key>` (no header if no key is configured, for a local server) and sends
`max_tokens`. Neither sends sampling parameters, a thinking setting or a forced tool choice.

## Inline research

A store with `research: { inline: true }` in its `.silica/config.yaml` and an adapter configured
researches a gap during the lookup itself, within what is left of the lookup's deadline. A finding
the gate accepts comes back in the answer as a fact (with the level the gate gave it and its store
update); when none does, the caller gets the usual research directive.
