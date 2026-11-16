# Silica in Pi

`packages/pi-extension` is a [Pi package](https://pi.dev/packages): an extension that gives Pi the
four Silica tools, a `/silica` command and a skill. The engine runs inside Pi's own process; nothing
else needs to be started.

## Build and try it

```sh
npm ci
npm run build:pi            # writes packages/pi-extension/dist/extension.mjs
pi -e packages/pi-extension/dist/extension.mjs
```

The package declares `pi.extensions` and `pi.skills` in its `package.json`, lists Pi's packages
(`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, and `typebox`) as peer dependencies with
the range `*`, and has no lifecycle scripts or native code. Silica's own code is bundled into the one
extension file.

## What it adds

- `silica_lookup`, `silica_verify`, `silica_submit`, `silica_status`: the same tools, wording and
  results as the MCP server. A result longer than `maxOutput` characters is cut, with a note.
- `/silica` (or `/silica status`): the stores and whether Silica may write to them. `/silica gaps`:
  the questions the stores could not answer.
- A skill that tells the agent when to look a fact up, how to read the label on it, and what to do
  when the store has no answer.

Writes to a store go through the same gate as everywhere else (`Engine.submit`) with the shell set to
`pi`. A store whose `write.confirm` is `interactive` is not written to yet: the confirmation dialog
comes with the hooks in the next phase.

## Settings

Settings are read from `silica.json` in Pi's agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`),
and from `.pi/silica.json` in the project when Pi trusts the project. The project's values replace
the agent directory's. A file that cannot be read or does not fit makes every Silica call fail with
the reason, rather than being skipped: answers must not come from a store other than the one you set up.

| Key          | Meaning                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------- |
| `config`     | A deployment file, as `silica --config`. Relative paths are relative to the settings file.          |
| `store`      | The store a call without a `store` uses.                                                            |
| `maxOutput`  | Most characters of one tool result (default 32000).                                                 |
| `deadlineMs` | The time one call may take, in milliseconds.                                                        |
| `server`     | `{ "url": "https://…/mcp", "tokenEnv": "NAME" }`: use a remote Silica server. Agent directory only. |

Without `config`, the deployment is found the way the command line finds it (`SILICA_CONFIG`,
`silica.config.yaml` in the working directory, the `SILICA_STORE_*` variables, your registry).
In a project Pi does not trust, the project's own `silica.config.yaml` and `.silica.yaml` are not looked
for; name a deployment in the agent directory's `silica.json` to use Silica there.

### A remote server

With `server` set, the extension registers that server with Pi's MCP support, with direct exposure
(its tools are `mcp__silica__silica_lookup` and so on), and registers no tools of its own. The token
is never stored: `tokenEnv` names the environment variable Pi reads when it connects. The URL must be
https, or http for this machine. It can only be set in the agent directory's file, never by a project.
