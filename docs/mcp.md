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

| Tool                                                                                         | When to call it                                                                                                                | Returns                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silica_lookup { query, store?, limit? }`                                                    | Before answering from memory about something the store may hold.                                                               | Facts, each with a verdict (was it just checked against its source, and how); gaps; `coverage`; a `research` directive when the store lacks an answer and wants one; a plain-text `summary`. With several stores and none named, every store is searched and each fact is labelled with its store. |
| `silica_verify { keys[] }` or `{ fact: { value, source, extract? } }`                        | To re-check facts now, or to check a value you found elsewhere against the source it names, before relying on it.              | Per-fact verdicts; or whether the source supports the value, and the terms it lacks. Nothing is stored.                                                                                                                                                                                            |
| `silica_submit { value, source, extract?, target?, gapId?, title?, attestExpires?, store? }` | When you found a value the store lacks or has wrong, with the source it came from.                                             | Whether the value was accepted (proposed to the store as a change, per the store's write settings), rejected with what is missing, or refused (for example a source not on the allowlist, which is never fetched).                                                                                 |
| `silica_status {}`                                                                           | To see which stores exist, whether they are healthy, whether Silica may write to them, and how many questions went unanswered. | Counts and states. No local paths.                                                                                                                                                                                                                                                                 |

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
`write.mode: recipe`, which only describes the change.

Contributors are credited only where the store says so (`write.attribution: credit`), and the label
comes from the transport (a token label on the network service), never from a tool's arguments. A
local stdio server has no label, so it credits no one.
