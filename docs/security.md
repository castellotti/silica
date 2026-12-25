# Security and privacy

What Silica protects, what it leaves to you, and where it keeps things. Report a vulnerability
privately through the repository's GitHub security advisories rather than in a public issue.

## What Silica does

- **Fetches only what is allowed.** A source is read only if the store's `sources.allow` (and the
  deployment's `egress.allow`, which can only narrow it) lists it. A source that does not match is
  never fetched and ends as `unverified (source-not-allowed)`. Web sources must be https; the
  fetcher refuses addresses that are not public hosts, and bounds the size of what it reads.
- **Fails closed.** A missing fetcher, an unreachable source, a deadline, an unexpected error: each
  ends as `unverified`. Nothing is shown as verified unless a check ran on that call.
- **Never executes store or source content.** Facts are compared as text. The regular-expression
  extractor is off unless a store turns it on, and runs with limits.
- **Keeps a model out of the trust path.** Verification is deterministic code. A research adapter
  may propose a value, and a person may submit one, but either enters a store only through the same
  checks as any other contribution, and as a reviewable change.
- **Proposes, never overwrites.** A writer opens a branch, pull request or recipe; it does not
  rewrite a store's history. `silica init` writes `write: { mode: disabled }`. A store with no
  `write.mode` gets its shell's default (`bot` on a network service, `local` in the CLI, Claude Code
  and Pi), so set the mode explicitly for any store you do not want written to. Who merges is the
  forge's decision.

## Network service

`silica mcp --http` ([deployment.md](deployment.md)) is meant to sit behind a TLS-terminating proxy.

- It refuses to listen beyond loopback without a credential, and rejects a token shorter than 16
  characters.
- **Static bearer tokens** are read from environment variables and compared in constant time. A token
  is never written to a log, the state volume or a store.
- **OAuth 2.1 resource-server mode** (`server.oauth`) validates access tokens from your own identity
  provider: signature (asymmetric algorithms only), issuer, audience (the token must have been
  issued for this server), expiry and, if configured, scopes. Silica issues no tokens and holds no
  secret. It publishes protected-resource metadata so clients can find the issuer, and answers an
  invalid token with `401` or `403` and a `WWW-Authenticate` challenge, as the MCP authorization
  specification requires.
- Browser requests are checked against `Origin` and `Host` (against DNS rebinding); request bodies
  and concurrent requests are limited.

## What goes into a commit or a pull request

With `write.attribution: none` (the default), commits and pull requests name no person and carry no
contributor label, and `silica verify-pr` fails a change whose
commit messages carry one. With `credit`, the caller's label (a static token's label, or the
identity provider's `sub`, reduced to letters, digits, `.`, `_` and `-`) is credited. Logs never
carry a contributor.

An attested fact records its person as `human:<label>`, where the label is the caller's label (from
the transport, or `--as` on the command line, which only an attested submission takes), never an
address. A local stdio server or Pi credits the label the person at that machine configured for
themselves (`--as` or `SILICA_AS`, Pi's `as`, which a project's settings cannot set); whoever can
change that configuration can teach in that name, as they could with `silica teach --as`, and an
agent whose tool calls run without a prompt can record a person's word in that name. An attestation
is only accepted under `credit`. Its optional `ref` (where it was said) and `said` (the person's
words) are written into the concept **as given**, and the pull request quotes them (as code, so
nothing in them is read as markup or as a mention): whatever a person said is stored verbatim and
becomes part of the store's history. The pull request names the person (`human:<label>`) only under
`credit`. Silica refuses an attested value, `ref` or `said` that holds an e-mail or IP address, or a
label such as `email:`, as it does for its own pull request text, but it cannot tell what else is
private: a client should show the person exactly what will be recorded before it submits.

## Upstream proposals

Proposing a person's attested fact to another repository ([upstream.md](upstream.md)) is off unless
the deployment file lists that repository under `upstream.repos`. It uses the credentials the
deployment already holds for its writers, and nothing else. A change goes out only on Silica's own
`silica/upstream-*` branch, so it never lands on the default branch and nothing else is
force-pushed. It is always a pull or merge request for a person to merge, and auto-merge is never
requested. The file is read with the git fetcher under `egress.allow`. A store that does not write
proposes nothing, and a store that asks first asks here too, naming the repository. A local-git
checkout is used only if its origin, for both fetch and push, is the listed repository.

The section's text is the caller's. Silica checks that it holds the fact's value and changes no
other section, and it refuses the same addresses and labels as in its own pull request text. Text
that opens an unclosed HTML comment or defines a link or footnote is refused, since it could hide
or change other sections. Whether the text is true is the person's word. The pull request names the
person only where the store credits contributors.

Promoting an attested fact (`silica_promote`) reads its source only if both the store's
`sources.allow` and the deployment's `egress.allow` allow it, as for any submission. A source that
is not allowed is refused with the rule that would allow it. Silica never adds that rule itself, and
listing a repository under `upstream.repos` does not add it to a store's sources. The change then
goes through the store's own writer and write policy.

## Credentials

Silica holds credentials only as the _names_ of environment variables in configuration
(`server.tokens[].env`, `credentials.github.tokenEnv`, `credentials.gitlab.tokenEnv`). A token
written into a config file is rejected. Credentials are passed to git and to the forge APIs only
for hosts you list, and error messages describe what failed without echoing a token.

## Where data lives

- **The store**: yours; Silica reads it and, if you allow it, proposes changes to it.
- **The state directory** (`SILICA_STATE_DIR`, default under `~/.local/state/silica`): clones of
  remote stores, a verdict cache, fetch caches, counters, and the _gaps_ (questions that were not
  answered, as a lookup text, so do not paste secrets into a query).
- **The registry** (`SILICA_HOME`): the stores you added.
- **Nothing is sent anywhere** except the fetches your allowlists permit, the forge API calls of a
  writer you configured, and, if you configure one, the research adapter you chose.

## Limits

The checks show that a fact still matches the text of its source. They do not show that the
source is right, and the weaker levels cannot see negation or a change of subject. Read
[limitations.md](limitations.md) with the numbers from the benchmark before relying on a
`terms-present` result.
