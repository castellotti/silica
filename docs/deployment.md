# Deploying Silica as a service

The image runs `silica mcp --http` (see [mcp.md](mcp.md)): the four tools over HTTP, with bearer
tokens, and no LLM anywhere in it. It needs Node, `git` and the one bundled file, and nothing else.

## What you need

- Docker (or Podman) and Docker Compose.
- A store: a git repository of OKF markdown (see the README), or a directory of one.
- A reverse proxy that terminates TLS (Caddy, nginx, a cloud load balancer). The service speaks plain
  HTTP and refuses to listen beyond loopback without a token; it does not do TLS itself.

## 1. Configure

Create `silica.config.yaml` next to `compose.yaml` before starting (if the file is missing, Docker
creates a directory of that name and the service fails to read it):

```sh
cp deploy/silica.config.example.yaml silica.config.yaml
```

Edit `silica.config.yaml` (leave `server.port` at 8787, which the image's health check uses; change the
host port in `compose.yaml` instead):

- `stores`: a `remote:` (cloned into the state volume and refreshed on an interval) or a `path:` of
  a directory you mount into the container.
- `server.tokens`: one entry per caller. The `label` is the name the caller is credited under where
  a store says `write.attribution: credit`; `env` names the variable holding the token.
- `egress.allow`: the most any store in this deployment may fetch from. A store's own
  `sources.allow` can only narrow it. Anything not listed is never fetched. Leave the section out
  and only the stores' allowlists apply.
- `credentials.github`: only if a store's `write.mode` is `bot` (below).

Make a token for each caller, at least 16 characters, from a secret store or `openssl`:

```sh
export SILICA_TOKEN_TEAM_A=$(openssl rand -hex 24)
```

## 2. Run

```sh
docker compose up -d --build
docker compose ps            # "healthy" once the stores are loaded
curl -s http://127.0.0.1:8787/healthz
```

The compose file publishes the port on the host's loopback only. The container runs as an
unprivileged user, with a read-only root file system, no capabilities and a tmpfs for `/tmp`. The
only thing it writes is the `silica-state` volume (clones, fetch caches, counters, gaps).

Check it from outside, the way an agent will, with the smoke test:

```sh
npm run smoke:container -- --build   # builds the image as silica:dev, then checks it
```

It starts a container against a copy of the fixture store and checks `/healthz`, a refused call
without a token, `silica_status` and `silica_lookup`.

## 3. Put TLS in front

Point the proxy at `127.0.0.1:8787`. Example for Caddy:

```
silica.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Clients then use `https://silica.example.com/mcp` with `Authorization: Bearer <token>`. Keep the
proxy's request size limit at or above `--max-body` (1 MiB), and do not let it cache. The service
checks the `Origin` header of browser requests; it checks `Host` only on a loopback bind, so have the
proxy accept only your own host name.

Register it with a client, for example Claude Code:

```sh
claude mcp add --transport http silica https://silica.example.com/mcp \
  --header "Authorization: Bearer $SILICA_TOKEN_TEAM_A"
```

## Tokens

- Tokens are read from the environment at start. To rotate one, change the variable and
  `docker compose up -d`; the service restarts and the old token stops working. A leaked token is
  revoked the same way, and the label tells you whose it was.
- A token is never written to a log, the state volume or a store. A caller's label is written to a
  store only where the store credits contributors.

## Writing back to a store

A service writes as a bot and never asks for confirmation, since nobody is there to ask. What it
does depends on each store's own `write.mode`:

- `disabled`: nothing is ever written; lookups and submissions answer only. The default.
- `recipe`: a change is described as data in the answer, and the caller applies it with its own
  tools. Nothing is held by the service.
- `bot`: a drifted fact or an accepted submission becomes a branch and a pull request, made through
  the GitHub API. The store needs a GitHub remote and the service needs a credential:

  ```yaml
  credentials:
    github: { tokenEnv: SILICA_GITHUB_TOKEN }   # or an app: see docs/github-writer.md
  ```

  Give the token only `contents: write` and `pull requests: write` on that repository, nothing
  else. Merging stays with a person or the reviewer (see [review.md](review.md)); the service never
  merges.

`local` mode (a local git worktree) needs a writable clone and a person's git credentials; it is for
a workstation, not this image.

## What is and is not recorded

The state volume holds, per day and never per request: counts of lookups, of questions the store
did not cover, of submissions; the gaps (a few individual terms from a question the store could not answer, with a
count and the day first and last seen; never the whole question or who asked); a cache of verdicts; and a short write ledger.
It holds no query text, no caller label, no token, no address and no timestamp finer than a day;
every record is checked for that before it is written. Logs on stderr are one JSON line per call
and per request: the day, what happened, the outcome and how long it took.

What leaves the service: fetches of the sources a fact names, from hosts on the allowlist, and
GitHub API calls in `bot` mode. A source off the allowlist is refused before any request is made.

## Updating and backing up

- Update: `git pull && docker compose up -d --build`. The state volume survives; it can also be
  deleted at any time, since everything in it is a cache or a counter that rebuilds.
- Back up the stores (they are git repositories) and your `silica.config.yaml`. The state volume
  does not need a backup.
- Logs: `docker compose logs silica`.

## Limits worth knowing

- One call may run for `deadlineMs`; a slower one is answered with a "Deadline:" result.
- Up to 16 requests are served at once; more get `503` with `Retry-After`.
- A request body over 1 MiB gets `413`. Results longer than 32,000 characters are cut with a note
  (`--max-output`). Change these by overriding the container command, for example
  `command: ["mcp", "--http", "--bind", "0.0.0.0", "--max-concurrent", "32"]`.
