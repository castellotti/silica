# Silica

Silica keeps a knowledge store from going stale, the way a silica gel packet keeps packaged goods dry.

Every fact in a Silica-managed store names the source it came from. When a fact is requested,
Silica checks it against that source with ordinary, deterministic code **before** returning it,
and says how far that check got. When a fact is missing, has drifted from its source, or cannot be
checked, Silica records the gap and starts research. The corrected fact goes back into the
store together with its source, as a reviewable change.

Silica is a personal open source project, built on my own time and equipment. It is not made on behalf of, or endorsed by, my employer.

## Status

**Version 0.1.0: pre-release.** The core library (fact model, extractors, verifier, lookup
pipeline), readers for OKF stores and Obsidian vaults, fetchers for local files, git over https and
web pages, a writer for GitHub, preliminary support for GitLab, the `silica` command, an MCP server (stdio and HTTP, with
optional OAuth 2.1 sign-in), a Claude Code plugin and a Pi extension are built and pass their
automated tests. Silica is usable today and in active use. [docs/limitations.md](docs/limitations.md)
explains what each check establishes. Interfaces and file formats may still change before 1.0.

Silica is also integrated into [Layman](https://github.com/castellotti/layman) as an optional extension,
with full support there: Layman keeps a knowledge store of your AI sessions' prompts and answers, and
Silica checks it fact by fact. See
[Layman's Silica guide](https://github.com/castellotti/layman/blob/main/docs/extensions/silica.md).

## Install

Run Silica from a clone of the repository (the npm packages are not published yet):

```sh
git clone https://github.com/castellotti/silica.git && cd silica
npm ci
npm run bundle -w @castellotti/cli
alias silica="node $PWD/packages/cli/dist/silica.mjs"
silica --version
```

Once published, the packages will be served by GitHub Packages, which asks for a token to install npm
packages even when they are public. Create a _classic_ personal access token with only the `read:packages`
scope (GitHub Packages does not accept fine-grained tokens for npm), sign in once, then install:

```sh
npm login --scope=@castellotti --auth-type=legacy --registry=https://npm.pkg.github.com
# username: your GitHub user name; password: the token
npm install --global @castellotti/cli
silica --version
```

Needs Node.js 26 or later and `git`. Ten minutes to a checked fact: [docs/quickstart.md](docs/quickstart.md).

## Documentation

|                                                                                                                                                 |                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [Quick start](docs/quickstart.md)                                                                                                               | install, make a store, check a fact                               |
| [Store author guide](docs/authoring.md)                                                                                                         | the fact model, `x-silica`, the store's policy                    |
| [Integration guide](docs/integration.md)                                                                                                        | checks behind a store you already have; `StoreAdapter`            |
| [What a check establishes](docs/limitations.md)                                                                                                 | each level, and the benchmark with its method and sample size     |
| [Security and privacy](docs/security.md)                                                                                                        | what is fetched, written and kept                                 |
| [MCP server](docs/mcp.md), [Claude Code](docs/claude-code.md), [Pi](docs/pi.md)                                                                 | use it from an agent                                              |
| [Upstream proposals](docs/upstream.md)                                                                                                          | propose a person's word to the repository it is about; promote it |
| [Deployment](docs/deployment.md)                                                                                                                | the network service, tokens and OAuth sign-in                     |
| [Review](docs/review.md), [GitHub](docs/github-writer.md), [GitLab](docs/gitlab.md), [Obsidian](docs/obsidian.md), [Research](docs/research.md) | the rest                                                          |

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

Integrations: an MCP server (local or networked, `docs/mcp.md`), a Claude Code plugin
(`docs/claude-code.md`) and a Pi extension (`docs/pi.md`); more plugins for agent harnesses are planned.
A store is an OKF bundle or, optionally, an Obsidian vault (`docs/obsidian.md`).

## Command line

The `silica` command reads a store. Only `silica pin --write` and `silica generate --write`
change its files, and only in the working tree (nothing is committed):

```sh
npm run bundle -w @castellotti/cli          # writes packages/cli/dist/silica.mjs
node packages/cli/dist/silica.mjs init my-store
cd my-store
silica check-store                     # OKF and Silica rules; exit code 1 on errors
silica lookup "service-a port"         # search, check each fact, label the result
silica verify --all                    # drift check; exit code 1 if a fact is not verified or attested
silica pin --all                       # compute pins from the sources; add --write to record them
silica generate generate.yaml         # propose concepts from declared sources; add --write to write them
silica verify-pr --base main --head HEAD   # the independent check of a store change (see docs/review.md)
silica review 12 --post               # run that check on pull request 12 and publish the report
silica submit --target svc/a --value 'port 8787' --file docs/a.md   # offer a value and its source; checked, then proposed
silica teach "Builds run on host b." --title "Build host" --as alex   # record a person's word (attested; see docs/authoring.md)
silica propose svc/a#port --repo https://git.example.com/team-x/svc-a --path README.md --append Port --text 'Listens on 8787.'   # propose a person's word to a repository in upstream.repos (see docs/upstream.md)
silica promote svc/a#port              # once merged: check the fact against the file Silica proposed it to, not the person's word
silica mcp --stdio                     # serve lookup, verify, submit, promote and status (and propose, with upstream.repos) to an MCP client (see docs/mcp.md)
silica mcp --http                      # the same as a network service with bearer tokens and limits
silica gaps list                       # knowledge gaps recorded by lookups
silica research run                    # close open gaps with a research adapter, through the submit gate (see docs/research.md)
silica status                          # stores, attestations lapsing soon, state directory and counters
```

Every command takes `--json`. Without `--config <file>`, the command uses the file named by
`SILICA_CONFIG`, then `silica.config.yaml` in the working directory, then the `SILICA_STORE_PATH` or
`SILICA_STORE_REMOTE` variables, then your registry (below), then the nearest enclosing directory
that holds `.silica/config.yaml`. `silica verify` fetches every source again and writes nothing, so it can run
on a schedule. `silica verify --all` checks the facts that name a verification mode and lists the
others without failing on them, grouped by why they were not checked:

```text
Not checked, the store holds a placeholder (2):
  services/service-b#owner
  …
Not checked, the fact's place in its concept does not exist (1):
  …
Not checked, no verification mode (3):
  …
```

In `--json` output, `unchecked` is a list of `{ "key": …, "reason": "placeholder" | "absent" |
"no-mode" }`. A fact whose source could not be reached is tried once more at the end of the run, at
least two seconds after it failed and within its own time limit; the report says which facts passed
or failed on that second attempt.

`silica lookup` answers with the facts that have a value, best first, up to `--limit`. A fact whose
place in the store holds the placeholder (`_Not found._`), or does not exist, takes no answer slot:
the next-ranked fact with a value takes it, and the empty ones are listed after the answers, one
line each, as known gaps (and in `--json` under `gaps`). Facts that name no verification mode rank
lower than those that do. Answers carry the fact's text without its footnote markers; the source is
in the line below the answer. `--within <prefix>` (repeatable) confines the lookup to concepts under
those paths, before ranking, so a part of a large store is not crowded out by the rest. `--also
<query>` (repeatable) adds another search to the same call: one question asked several ways costs
one read of the store instead of one per search, and each fact says which search found it (see
"Several searches in one call" in `docs/mcp.md`).

### Pins

A pin records what a fact's source looked like when the fact was last checked: a hash of the
extracted source region, the source revision, the time, and `fact`, a fingerprint of the fact
(its text without footnotes, source recipe, extractor and mode). A later check can then answer
`unchanged` without comparing text while the source has not moved. `silica pin <fact-key>… | --all`
fetches each fact's source (once per source) and reports the pin it would write:

- a `pinned` fact is pinned only if it has at least one checkable term and every term occurs in
  the source region; otherwise it is reported as not pinned, with the missing terms, and the
  command exits with code 1;
- a `derived` fact is only compared with its source unless you pass `--derived`;
- an attested fact, a fact with no mode and a placeholder have nothing to pin;
- a pin that already says the same (same region hash, revision and fingerprint) is left alone, so
  running the command again changes nothing while the sources stay put.

Without `--write` nothing is changed. With `--write` the pins are written into the store's files
in the working tree, as one-line changes to the fact entries; the rest of each file stays as it
was. Nothing is committed, and a store that Silica keeps as a clone of a remote is not written to:
add a working copy with `silica store add <id> --path <directory>` and pin there. A `pinned` fact
whose pin is missing is an error that `silica check-store` reports; `silica pin` restores it.

### Generating a store

`silica generate <generate.yaml>` builds concepts from sources, in code, with no model involved.
It fetches each source once, scans it, writes one concept per document, and gives every fact a
`derived` entry (the extractor reproduces what the concept says) and, unless `pin: false`, a pin.
Without `--write` it reports what it would write and changes nothing. With `--write` the files are
written into the working tree through the same writer as `silica pin`; nothing is committed, and
a store that Silica keeps as a clone of a remote is not written to. A second run changes nothing
while the sources stay put. Provenance is written as footnotes.

```yaml
v: 1
pin: true # default; false writes no pins
sources:
  - from: { kind: file, dir: docs, glob: "**/*.md" } # a directory and a glob, or `path:` for one file
    concept: "docs/{path}" # {stem}: file name; {path}: path under dir, without extension
    type: Document # OKF type of a new concept (default Document)
    sourceId: doc # key of the recipe in x-silica.sources (default source)
    codeblocks: [install, run, test, build] # headings whose code blocks become facts (default)
  - from:
      { kind: git, repo: "https://git.example.com/team-x/svc", ref: main, dir: docs, glob: "*.md" }
    concept: "svc/{stem}"
  - from: { kind: file, path: snapshots/service-a/config.json }
    concept: services/service-a-config
    sourceId: config
    facts: # facts named by hand: the extractor does the work
      - { id: port, at: { field: port }, extract: { kind: json-pointer, pointer: /server/port } }
```

The markdown scanner makes a fact of each top-level section (the shallowest heading level, not
counting a lone first `#` title; sub-sections belong to their section) and of each code block under
a heading that starts with one of the `codeblocks` words. It leaves a section out, and says why, when
the section is empty, has footnotes, shares its heading with another section, or holds a
sub-heading that would end it inside the concept. A source named `package.json` gets the `package-json` scanner (the `name` and `version` as fields
`package_name` and `version`, and each script as a section `Script: <name>`); one named `Makefile`
gets the `makefile` scanner (a section `Make target: <name>` holding each target's recipe), which
needs the store's `allowRegexExtractor` and otherwise reports that the targets were left out. Name
`scanners: [markdown]` and so on to choose by hand. Running `generate` again is safe: a changed
section is updated, a new one added, and a fact whose place in the source is gone is set to the
placeholder and reported (never deleted; `silica verify` then reports it as not covered), and comes
back when the section does. Text, frontmatter and facts that people added are kept. The sources must be allowed by the store's
`sources.allow`, as for any fetch. A fact of the store that has the same id but names another
place, source or extractor, and every hand-written (`pinned` or `attested`) fact, is left alone.
Exit code 1 if a source could not be read or a fact could not be generated.

### Repairing drifted facts

When a lookup finds that a `derived` fact no longer matches its source, it answers with the source's
current text (labelled `re-derived`) and proposes the correction to the store. What happens is set by
`write.mode` in the store's `.silica/config.yaml`; without it, or with `disabled`, nothing is written:

```yaml
write: { mode: local } # or: recipe, disabled
```

- `local`: a branch of the store's repository is made in a separate git worktree (under the state
  directory, so your checkout is never touched), committed and pushed with your own git credentials,
  and a pull request is opened with `gh` when it is installed and signed in. Without `gh` the pushed
  branch is returned. Only branches named `silica/...` are ever reset or force-pushed.
- `recipe`: the steps (create branch, write each file with its full new content, open the pull
  request) are returned as data for a client with its own forge tools to run. Nothing is written.

Facts one source change drifted are repaired together, in one branch and one pull request.

### Store settings

A store's own settings are in `.silica/config.yaml`. Besides the source allowlist and write policy,
`exclude` lists directories (or files) that Silica never reads, relative to the store root:

```yaml
exclude: [tools, drafts/old]
```

Markdown files at or under an excluded path are not concepts, are not checked by `silica check-store`,
and do not count when Silica compares the files it read with the store's git commit, so a store
that keeps helper notes or scripts in its repository still reports a clean revision. Entries match
whole path segments (`tools` does not exclude `tools-extra`), and `.gitignore` is not consulted.
Paths starting with `.` are never read anyway and cannot be listed; `.silica/config.yaml` is always
read.

`silica check-store` also warns about pins that cannot work: a pinned fact whose text has no
checkable term (a number, version, name or code span) can only ever become stale, and a pin
without a fact fingerprint, or with one that no longer matches the fact, can never report
`unchanged`.

### Several stores and directories

Your registry (`~/.config/silica/registry.yaml`; `SILICA_HOME` or `XDG_CONFIG_HOME` move it) lists the
stores you use and the directories you follow. A directory is an ordinary store, with
`role: directory` in its config, that lists other stores, one `Knowledge Store` concept each.
Listing is not access: a store a directory lists is only known until you add it, and its content is
never served before.

```sh
silica store add service-a --path ../service-a      # or --remote <url> [--branch <name>]
silica directory add https://example.com/directory.git   # add --auto-clone to clone what it lists
silica store list                                   # state of each store, and the listed ones
silica store add team-x-handbook                    # clone a store a directory lists
silica store use service-a                          # the default store
silica store which                                  # what a lookup without --store uses
```

A store is `available` (cloned or readable and served), `listed` (a directory lists it; not
served) or `unreachable` (the clone or path failed; the reason is shown). A call without
`--store` uses, in order: `SILICA_STORE`, the `.silica.yaml` in the working directory (`store: <id>`
or `stores: [<id>, …]`), the registry's `use` store, the only store. With none of those and
several stores, `silica lookup` searches every available store and labels each hit with its store.
When no available store has a fact for a query, the answer names a listed store that matches it and
what reading it takes. A store in your registry wins over a directory entry with the same id; the
ignored entry is reported. Directory entries are cloned only over `https` unless you set
`SILICA_ALLOW_LOCAL_REMOTES=1`.

## Running as a service

The repository builds a container image that runs the MCP service over HTTP with bearer tokens:
`docker compose up -d --build` with a `silica.config.yaml` (see `deploy/`, `compose.yaml` and
[docs/deployment.md](docs/deployment.md)). The image contains no LLM.

## Development

Requirements: Node.js 26 or later, npm, git, and `openssl` (the fetcher tests make a
throwaway certificate for their local HTTPS servers).

```sh
npm ci
npm run check        # lint, typecheck and tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout, scripts and how changes are reviewed.

## License

Apache License 2.0. See [LICENSE](LICENSE).
