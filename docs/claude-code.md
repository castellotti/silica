# The Claude Code plugin

The plugin puts Silica in Claude Code in one install: the MCP tools (`silica_lookup`,
`silica_verify`, `silica_submit`, `silica_status`), the `silica` command on the Bash tool's `PATH`,
a skill that tells the agent when to look a fact up, how to read the label on it, and what to do when
the store has no answer, and three hooks that do not depend on the model remembering to.

## Install

The plugin is built from this repository into one directory (under 2 MB, nothing to install
afterwards; it needs Node 26 on the machine):

```sh
npm ci
npm run build:plugin        # writes packages/plugin-claude-code/dist/silica
claude plugin validate .    # checks the marketplace and the plugin
claude plugin marketplace add ./
claude plugin install silica@silica
```

Claude Code asks for the settings below when the plugin is enabled (`/plugin configure
silica@silica` changes them later; `claude plugin install … --config KEY=VALUE` sets them without
asking). All are optional:

| Setting        | What it is                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `store_path`   | A knowledge store on this machine (a directory with `.silica/config.yaml`).                        |
| `store_remote` | An https git URL of a store; Silica keeps a clone of it in the plugin's data directory.            |
| `person`       | Your label, such as `alex`: what you teach is recorded as yours (`human:<label>`). Empty: none.    |
| `server_url`   | The `/mcp` URL of a Silica network server (see `docs/mcp.md`). Used by the `silica-remote` server. |
| `server_token` | Its bearer token. Stored in the system's secure storage, never in a settings file.                 |

With neither `store_path` nor `store_remote`, the local server uses the store around the project
(the nearest directory with `.silica/config.yaml`) or your Silica registry, like the command line
does. If there is none, the `silica` server reports why when it starts.

`person` is how a person's word gets into the store from a conversation: the local server passes it
to `silica mcp --stdio` as `SILICA_AS`, and an attested `silica_submit` is recorded as that person's
([integration.md](integration.md), Teaching). Without it, a person's word (an attested submission)
is refused; other submissions work as before. The label is credited only for what is submitted, not
for repairs a lookup proposes. Claude Code shows each `silica_submit` call before it runs, so you
see what will be recorded as yours, unless you have allowed the tool without asking: then the agent
can record a person's word in your name without a prompt. The store must still take a person's word
(`sources.allowAttestedSubmissions`) and credit contributors (`write.attribution: credit`).

## What it starts

- **`silica`**: `silica mcp --stdio --shell claude-code` from the plugin's own bundle. It reads and
  checks the store you configured. State (counters, gap records, clones) is kept under
  `${CLAUDE_PLUGIN_DATA}/state`, which survives plugin updates.
- **`silica-remote`**: a connection to a Silica network server, from `server_url` and
  `server_token`. Without them it shows as failed in `/mcp`; turn it off there if you only use a
  local store.

## Writing

The plugin writes through the same submit gate as everything else, and only as a proposal: a
`local-git` change is a branch in the store's own repository, made in a separate worktree, never a
change to the files you are working in. Which stores may be written is the store's own `write`
setting; the plugin's default is `local-git` with `confirm: interactive`.

Under `--shell claude-code`, your approval of the tool call in Claude Code is the confirmation:
`silica_lookup` and `silica_submit` are not marked read-only when a store may be written to, so
Claude Code asks before each call unless you allow the tool. A store with `confirm: never`, or
`mode: disabled`, behaves as it says. A call that is not approved changes nothing.

## Using it

The skill (`/silica:silica`, and loaded by the agent when a question matches) tells the agent to
look facts up before answering from memory, to say when a fact is not verified, and, when a lookup
returns a research directive, to investigate with primary sources and call `silica_submit` with
where it found the value.

## Hooks

The plugin's hooks run `silica hook <event>`, which reads the event JSON Claude Code sends and
answers on stdout.

| Event              | What Silica does                                                                                                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UserPromptSubmit` | Looks the prompt up in the store (3 seconds at most) and gives the model the facts it found as context, each with its label, and the research directive when the store cannot answer. Says nothing when nothing matches.                                                         |
| `PostToolUse`      | After `silica_lookup`: notes that the turn needs research if the result carries a research directive. After `silica_submit`: notes that it was answered.                                                                                                                         |
| `Stop`             | If research was needed and no `silica_submit` followed, sends the model back once to look into it or to say plainly that the answer is unverified. It never blocks twice in a turn, and never when Claude Code reports that a stop hook is already running (`stop_hook_active`). |

The hooks never write to a store (they run the engine read-only, whatever the store's `write`
setting is), reach the network only through the engine, and never get in the way: with no store
configured, no state directory, a slow source or input they cannot read, they print nothing and exit
0. Set `SILICA_HOOK_DEBUG=1` to have the reason printed on stderr.

What they keep is under `${CLAUDE_PLUGIN_DATA}/state/hooks`: one small file per session with the
state of the turn, and `counters.json`, the content-free counts of what the hooks did
(`promptLookups`, `promptInjected`, `researchNeeded`, `submitsAfterDirective`, `stopBlocks`).
