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
a runtime that assembles them from configuration. There is no command-line tool or server yet, and
nothing writes to a store. Interfaces, file formats and package names will change without notice.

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

Planned integrations include a command-line tool, an MCP server (local or networked), and plugins
for agent harnesses.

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
