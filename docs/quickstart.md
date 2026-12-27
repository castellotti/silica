# Quick start

Ten minutes from nothing to a fact that Silica checks against its source. You need Node 26 or newer
and `git`.

## 1. Install

The packages are not published yet, so run Silica from a clone of the repository:

```sh
git clone https://github.com/castellotti/silica.git && cd silica
npm ci
npm run bundle -w @castellotti/cli
alias silica="node $PWD/packages/cli/dist/silica.mjs"
silica --version
cd ..   # so that your store is not made inside the clone
```

Once they are published, you can install the command globally instead:

```sh
npm login --scope=@castellotti --auth-type=legacy --registry=https://npm.pkg.github.com
# username: your GitHub user name; password: a classic token with the read:packages scope
npm install --global @castellotti/cli
silica --version
```

The packages will be served by GitHub Packages, which asks for a token to install npm packages even
when they are public. It does not accept fine-grained tokens for npm, so make a classic one with only
`read:packages`.

## 2. Make a store

A store is a directory (usually a git repository) of markdown files. `silica init` makes an empty one:

```sh
silica init team-notes --title "Team notes"
cd team-notes
```

Silica reads only what a store lists in `sources.allow`. Say where facts may be checked from, in
`.silica/config.yaml`:

```yaml
sources:
  allow:
    - { kind: file, path: snapshots }
```

## 3. Add a fact that names its source

Put the source next to the store, and one concept that cites it:

```sh
mkdir snapshots services
echo '{ "server": { "port": 8787 } }' > snapshots/config.json
```

`services/api.md`:

```text
---
type: Service
title: api
description: The public API service.
sources:
  - id: config
    resource: snapshots/config.json
    title: api default configuration
x-silica:
  v: 1
  sources:
    config: { kind: file, path: snapshots/config.json }
  facts:
    - id: port
      at: { field: port }
      source: config
      mode: derived
      extract: { kind: json-pointer, pointer: /server/port }
port: 8787
---

# API

The api service listens on the port in its configuration.[^config]

[^config]: api default configuration
```

The fact `services/api#port` says: the frontmatter field `port` is whatever `/server/port` is in
`snapshots/config.json`. The [store author guide](authoring.md) explains each part.

## 4. Check it

```sh
silica check-store          # the store follows the rules; exit code 1 on errors
silica lookup "api port"    # search, check each fact against its source, label the answer
silica verify --all         # re-check every fact; exit code 1 if one is not verified
```

```text
[VERIFIED: re-derived] api (services/api#port)
  8787
  Source: snapshots/config.json at sha256:c4ec44263828
  The fact matches the current source text exactly; whether the source itself is correct was not checked.
```

Change the port in `snapshots/config.json` and run `silica verify --all` again: the fact is now
reported as `UNVERIFIED: source changed` (problem `drifted`), with the live value, and the command exits with 1. Nothing was changed in
the store; deciding what to do is up to you (or, with a writer configured, a pull request).

What each label does and does not establish is in [limitations.md](limitations.md).

## 5. Use it from an agent

| Where                    | How                                               |
| ------------------------ | ------------------------------------------------- |
| Any MCP client           | `silica mcp --stdio` ([mcp.md](mcp.md))           |
| Claude Code              | the plugin ([claude-code.md](claude-code.md))     |
| Pi                       | the extension ([pi.md](pi.md))                    |
| A team, over the network | the Docker image ([deployment.md](deployment.md)) |
| On pull requests         | `silica verify-pr` ([review.md](review.md))       |

Without a `--config`, the command uses `SILICA_CONFIG`, then `silica.config.yaml` in the working
directory, then `SILICA_STORE_PATH` or `SILICA_STORE_REMOTE`, then your registry (`silica store
add`), then the nearest enclosing directory that holds `.silica/config.yaml`. To point at a store
explicitly, run `SILICA_STORE_PATH=./team-notes silica lookup "api port"`.

## Where next

- [Store author guide](authoring.md): the fact model, `x-silica`, and the store's policy.
- [Integration guide](integration.md): put Silica's checks behind a knowledge store you already have.
- [Security and privacy](security.md).
