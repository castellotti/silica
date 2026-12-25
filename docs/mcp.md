# The MCP server

`silica mcp --stdio` serves five tools (six where the deployment lists repositories for
[upstream proposals](upstream.md)) to an agent over the Model Context Protocol, using the same
engine and the same rules as the command line. A client that starts it (Claude Code, an editor, any
MCP client) talks to it on stdin and stdout; Silica prints nothing else there.

```sh
silica mcp --stdio                      # uses the deployment found like any other command
silica mcp --stdio --config silica.config.yaml --max-output 16000
```

Register it with a client the usual way, for example in Claude Code:

```sh
claude mcp add silica -- silica mcp --stdio --config /path/to/silica.config.yaml
```

The server is built on the TypeScript SDK `@modelcontextprotocol/server` 2.4. Each call stands
alone: the server keeps no session state, so any client can call any tool at any time.

## The tools

| Tool                                                                                                             | When to call it                                                                                                                      | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silica_lookup { query \| queries[], store?, limit?, within? }`                                                  | Before answering from memory about something the store may hold.                                                                     | Facts, each with a verdict (was it just checked against its source, and how); gaps; `coverage`; a `research` directive when the store lacks an answer and wants one; a plain-text `summary`. With several stores and none named, every store is searched and each fact is labelled with its store. `within` (concept-path prefixes, whole segments) confines the search to those parts of the store. `queries` asks several searches in one call (below). |
| `silica_verify { keys[] }` or `{ fact: { value, source, extract? } }`                                            | To re-check facts now, or to check a value you found elsewhere against the source it names, before relying on it.                    | Per-fact verdicts; or whether the source supports the value, and the terms it lacks. Nothing is stored.                                                                                                                                                                                                                                                                                                                                                   |
| `silica_submit { value, source, extract?, target?, gapId?, title?, attestExpires?, ref?, said?, tags?, store? }` | When you found a value the store lacks or has wrong, with the source it came from.                                                   | Whether the value was accepted (proposed to the store as a change, per the store's write settings), rejected with what is missing, or refused (for example a source not on the allowlist, which is never fetched).                                                                                                                                                                                                                                        |
| `silica_propose { fact, target: { repo, path, ref? }, edit, store? }`                                            | After a person's word was recorded, to propose it to the repository the fact is about. Only where the deployment lists repositories. | Whether the edit (a section the caller wrote) was proposed as a pull or merge request, or why not: the missing terms when the section does not hold the fact's value. See [upstream.md](upstream.md).                                                                                                                                                                                                                                                     |
| `silica_promote { fact, source?, extract?, store? }`                                                             | When a fact rests on a person's word and its source now holds the value (for example once a proposal was merged).                    | Whether the store change that checks the fact against the source was proposed, or why not: the missing terms when the source does not hold the value yet, or the rule that would allow a source the store does not. See [upstream.md](upstream.md#promotion).                                                                                                                                                                                             |
| `silica_status {}`                                                                                               | To see which stores exist, whether they are healthy, whether Silica may write to them, and how many questions went unanswered.       | Counts and states, and per store how many facts are attested, lapse within 30 days, or have lapsed. No local paths.                                                                                                                                                                                                                                                                                                                                       |

`source` is where the value is, never its text: `{kind: "http", url}`, `{kind: "file", path}`,
`{kind: "git", repo, path, ref?}`, or `{kind: "attested"}` for stores that accept a named person's
word. Silica fetches the source itself, under the store's source allowlist. With an attested
source, `attestExpires` is when the person's word lapses, `ref` where they said it (a URL or a
reference the client understands; never fetched) and `said` their own words, stored verbatim (see
[authoring.md](authoring.md)). In a store with a notes folder (`teach.folder`), an attested value
with a `title` and no `target` makes a new note there, with optional `tags`; with `teach.expiresDays`
set, `attestExpires` may be left out. An attested fact in a `silica_lookup` or `silica_verify` answer
carries `attestExpires` and, when recorded, `attestRef`, and `attestLapsesInDays` when it lapses
within 30 days; its verdict is `attested` while the attestation holds and `unverified` (`expired`)
after, never verified. `silica_submit`'s description tells the client to submit a person's words
only once the person has confirmed them.

Every tool has an input schema and an output schema, and returns the result both as
`structuredContent` and as the same JSON in a text block. Tool descriptions say when to call the
tool, because a client may not pass on the server's instructions.

## Several searches in one call

A client that turns one question into several searches (other phrasings, other key terms) gives
them as `queries`, 1 to 8 strings of 1 to 1,000 characters, instead of `query`; exactly one of the
two is given. Asking them one call at a time costs a read of the store and a round trip each; in one
call they share one read of each store and one deadline, so on a large store the answer comes back
in about the time of one lookup.

- **Merge.** Each search picks its facts as it would alone (best first, up to `limit` with a value,
  and the empty ones among its top `limit`). The picks are taken round-robin by rank, one from each
  search in turn, the first occurrence of a fact key winning, cut at `limit` facts with a value and
  `limit` without. Rank is not compared across searches, because relevance scores of different
  searches are not comparable. Each fact is checked once.
- **Gaps.** Each search that found nothing usable records its gap under its own terms, exactly as a
  lookup of that search alone would, so gap counts mean the same as before; searches with the same
  terms are one gap. To decide this, every fact a search picked is checked, even one the merge then
  left out of the answer.
- **Research.** Inline research, where a store has it, runs at most once per call, for the first
  search with a gap. The `research` directive names the search it is about (`query`).
- **Coverage** is that of the merged facts, by the rule of a single search. `within` applies to
  every search. With several stores, each store answers all the searches and the stores are merged
  as usual.
- **Which search found what.** With more than one search the answer has `queries: [{ store, query,
  keys, gapId? }]`: the fact keys each search brought into the answer (a fact two searches found
  counts for the one that brought it first) and the gap it recorded, if any. The text summary tags
  each fact with its search.

One search in `queries` is the same lookup as `query`: the answer is identical, byte for byte, and
has no `queries` field. A client detects support from `tools/list`: the `silica_lookup` input
schema has a `queries` property. On the command line, `silica lookup <query> --also <query>...`
asks the same way.

## Annotations

Annotations are set from the configuration, not by hope. With the write mode of every store
`disabled`, `silica_lookup`, `silica_submit` and `silica_promote` are marked read-only: nothing a call does can change
a store. Otherwise they are not, because a lookup may repair a drifted fact, and a submission or a
promotion is proposed to the store. They are never marked destructive: a change is always a proposal (a branch,
a pull request, or a recipe), not an overwrite. `silica_propose` is never marked read-only, because
it writes to another repository, and never destructive, for the same reason. `silica_verify` and `silica_status` never change a
store and are always read-only. Annotations are computed when the server starts.

## Size

A result is cut to `--max-output` characters (default 32,000, or `SILICA_MCP_MAX_OUTPUT`; at least
2,000). The least relevant entries go first (the last facts, gaps and so on), and the result says
what was left out in `truncated`. A lookup's `queries` is cut last, and each search's `keys` keeps
only the facts and gaps the cut answer still holds.

## Writing from a stdio server

Who may change a store is decided by the store's `write` settings and the shell that runs Silica
(see the README). A stdio server has no one to ask, so a store that wants confirmation before
writing (`write.confirm: interactive`, the default outside a server) is never written to from here;
set `write.confirm: never` for a store you want a local agent to propose changes to, or use
`write.mode: recipe`, which only describes the change. A client that shows the user each call before it
runs (Claude Code) can start the server with `--shell claude-code`: the user's approval of the call
then counts as the confirmation (see `docs/claude-code.md`).

Contributors are credited only where the store says so (`write.attribution: credit`), and the label
comes from the transport (a token label on the network service), never from a tool's arguments. A
local stdio server has one person at the other end: it credits them under the label given with
`silica mcp --stdio --as <label>` (or `SILICA_AS`) for what they submit, and no one without it (nor
on repairs a lookup proposes). An attested submission needs that label.

## As a network service

`silica mcp --http` serves the same tools over Streamable HTTP, for agents that are not on the
machine that holds the store. It is stateless: each request is answered on its own, with no session.
It serves current clients and, as a fallback, 2025-era ones that open with `initialize`.

```yaml
# silica.config.yaml
stores:
  - { id: main, remote: https://github.com/example/knowledge }
server:
  bind: 0.0.0.0 # default 127.0.0.1
  port: 8787 # default 8787
  tokens: # the names of environment variables; the tokens themselves are not in the file
    - { label: team-a, env: SILICA_TOKEN_TEAM_A }
    - { label: team-b, env: SILICA_TOKEN_TEAM_B }
```

```sh
SILICA_TOKEN_TEAM_A=... SILICA_TOKEN_TEAM_B=... silica mcp --http --config silica.config.yaml
```

- **Endpoint:** `POST /mcp`. `GET /healthz` answers `{"ok":true}` without a token and says nothing else.
- **Tokens:** callers send `Authorization: Bearer <token>`. A token must be at least 16 characters.
  Tokens are compared in constant time. A missing or wrong token gets `401`. A configured token
  whose environment variable is unset stops the service from starting.
- **The label** of the token that was presented is the caller's contributor name. It is written to
  the store only where the store credits contributors (`write.attribution: credit`), and never
  comes from tool input.
- **No token, no network:** without any token, only a loopback address (`127.0.0.1`, `::1`,
  `localhost`) is served. Binding anything else, such as `0.0.0.0`, is refused at start-up.
- **TLS:** the service speaks plain HTTP. Put a reverse proxy that terminates TLS in front of any
  address other than loopback.
- **Origin:** a request that carries a browser `Origin` header is refused unless the origin is
  localhost or listed in `--allow-origins host,host`. Requests without one (agents, `curl`) are
  not affected. On a loopback bind the `Host` header is checked too, against DNS rebinding.
- **Limits:** a request body over `--max-body` bytes (default 1 MiB) gets `413`; more than
  `--max-concurrent` requests in flight (default 16) get `503` with `Retry-After`.
- **Deadline:** every call has `--deadline` milliseconds (default: the deployment's `deadlineMs`).
  The engine answers what it could not finish in time with a `deadline` verdict; a call that is
  still running five seconds after that is answered with an error result that begins "Deadline:",
  never a dropped connection.
- **Writing:** a service writes as a bot and never asks for confirmation, since nobody is there to
  ask. A store that should not be written to says `write.mode: disabled` (or `recipe`).
- **Logs:** one JSON line per call and per request on stderr: the day, what happened, the outcome
  and the duration. They never hold what was asked, the label, tokens or addresses; every line is
  checked by the same privacy rules as the state files, and one that fails is replaced by a line
  saying so.
