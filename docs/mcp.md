# The MCP server

`silica mcp --stdio` serves four tools to an agent over the Model Context Protocol, using the same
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

| Tool                                                                                         | When to call it                                                                                                                | Returns                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silica_lookup { query, store?, limit?, within? }`                                           | Before answering from memory about something the store may hold.                                                               | Facts, each with a verdict (was it just checked against its source, and how); gaps; `coverage`; a `research` directive when the store lacks an answer and wants one; a plain-text `summary`. With several stores and none named, every store is searched and each fact is labelled with its store. `within` (concept-path prefixes, whole segments) confines the search to those parts of the store. |
| `silica_verify { keys[] }` or `{ fact: { value, source, extract? } }`                        | To re-check facts now, or to check a value you found elsewhere against the source it names, before relying on it.              | Per-fact verdicts; or whether the source supports the value, and the terms it lacks. Nothing is stored.                                                                                                                                                                                                                                                                                              |
| `silica_submit { value, source, extract?, target?, gapId?, title?, attestExpires?, store? }` | When you found a value the store lacks or has wrong, with the source it came from.                                             | Whether the value was accepted (proposed to the store as a change, per the store's write settings), rejected with what is missing, or refused (for example a source not on the allowlist, which is never fetched).                                                                                                                                                                                   |
| `silica_status {}`                                                                           | To see which stores exist, whether they are healthy, whether Silica may write to them, and how many questions went unanswered. | Counts and states. No local paths.                                                                                                                                                                                                                                                                                                                                                                   |

`source` is where the value is, never its text: `{kind: "http", url}`, `{kind: "file", path}`,
`{kind: "git", repo, path, ref?}`, or `{kind: "attested"}` for stores that accept a named person's
word. Silica fetches the source itself, under the store's source allowlist.

Every tool has an input schema and an output schema, and returns the result both as
`structuredContent` and as the same JSON in a text block. Tool descriptions say when to call the
tool, because a client may not pass on the server's instructions.

## Annotations

Annotations are set from the configuration, not by hope. With the write mode of every store
`disabled`, `silica_lookup` and `silica_submit` are marked read-only: nothing a call does can change
a store. Otherwise they are not, because a lookup may repair a drifted fact and a submission is
proposed to the store. They are never marked destructive: a change is always a proposal (a branch,
a pull request, or a recipe), not an overwrite. `silica_verify` and `silica_status` never change a
store and are always read-only. Annotations are computed when the server starts.

## Size

A result is cut to `--max-output` characters (default 32,000, or `SILICA_MCP_MAX_OUTPUT`; at least
2,000). The least relevant entries go first (the last facts, gaps and so on), and the result says
what was left out in `truncated`.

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
local stdio server has no label, so it credits no one.

## As a network service

`silica mcp --http` serves the same four tools over Streamable HTTP, for agents that are not on the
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
