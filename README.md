# Silica

Silica keeps a knowledge store from going stale, the way a silica gel packet keeps packaged goods dry.

Every fact in a Silica-managed store names the source it came from. When a fact is requested,
Silica checks it against that source with ordinary, deterministic code **before** returning it,
and says how far that check got. When a fact is missing, has drifted from its source, or cannot be
checked, Silica records the gap and starts research. The corrected fact goes back into the
store together with its source, as a reviewable change.

## Status

**Pre-alpha.** Nothing here is usable yet. The repository contains the core library (fact model,
extractors, verifier, read-only lookup pipeline), a reader for Open Knowledge Format stores, source
fetchers for local files, git repositories over HTTPS and web pages, a JSON-file state store, and
a runtime that assembles them from configuration, and a `silica` command-line tool. There is no
server yet, and nothing writes to a store. Interfaces, file formats and package names will change
without notice.

## Goals

- **Verify before returning.** Every answer carries the level of verification it reached on that
  call. Unverified content is always labelled as such.
- **Deterministic first.** Anything that can be checked in code is checked in code. Language
  models are optional, and their output never enters a store without passing the same checks as
  any other contribution.
- **Stores are git repositories.** Changes arrive as pull requests, and your forge's normal
  permissions decide who can merge them.
- **Small and embeddable.** The core contains only the verification and research layers. Store
  formats, source fetchers, writers and integrations are separate, optional packages.
- **Zero cost by default.** Everything works with free forge features and locally run commands.
  Hosted CI and paid plan features are optional.

Planned integrations include an MCP server (local or networked) and plugins for agent harnesses.

## Command line

The `silica` command reads one store and never writes to it:

```sh
npm run bundle -w @silica/cli          # writes packages/cli/dist/silica.mjs
node packages/cli/dist/silica.mjs init my-store
cd my-store
silica check-store                     # OKF and Silica rules; exit code 1 on errors
silica lookup "service-a port"         # search, check each fact, label the result
silica verify --all                    # drift check; exit code 1 if a fact is not verified or attested
silica gaps list                       # knowledge gaps recorded by lookups
silica status                          # stores, state directory and counters
```

Every command takes `--json`. Without `--config <file>`, the command uses the file named by
`SILICA_CONFIG`, then `silica.config.yaml` in the working directory, then the `SILICA_STORE_PATH` or
`SILICA_STORE_REMOTE` variables, then the nearest enclosing directory that holds
`.silica/config.yaml`. `silica verify` fetches every source again and writes nothing, so it can run
on a schedule. `silica verify --all` checks the facts that name a verification mode and lists the
others without failing on them.

## Development

Requirements: Node.js 22.19 or later, npm, git, and `openssl` (the fetcher tests make a
throwaway certificate for their local HTTPS servers).

```sh
npm ci
npm run check        # lint, typecheck and tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout, scripts and how changes are reviewed.

## License

Apache License 2.0. See [LICENSE](LICENSE).
