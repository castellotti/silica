# Writing to a store through GitHub

With `write.mode: bot`, Silica proposes a change to a store as a branch and a pull request on
GitHub, using a credential the deployment holds. This page says how to set it up and gives a
checklist to try it on a test repository before pointing it at a real store.

## Credentials

In `silica.config.yaml`, name the environment variables that hold the credential (the file never
holds the secret):

```yaml
credentials:
  github: { tokenEnv: SILICA_GITHUB_TOKEN }
  # or, for a GitHub App:
  # github: { app: { idEnv: SILICA_APP_ID, keyEnv: SILICA_APP_KEY, installationEnv: SILICA_APP_INSTALLATION } }
```

- A **token** (a fine-grained personal access token, scoped to the store repository) needs
  _Contents: read and write_ and _Pull requests: read and write_.
- A **GitHub App** needs the same two permissions, installed on the store repository. Silica signs a
  short-lived JWT (RS256) with the App's private key and exchanges it for an installation token.
  The key may be given with `\n` for line breaks.

The store's `origin` (or its `remote` in the deployment file) must be a `github.com` repository.

## Policy

In the store's `.silica/config.yaml`:

```yaml
write: { mode: bot, attribution: none, confirm: never, automerge: derived-only, gate: manual }
```

- `mode`: `bot` | `local` | `recipe` | `disabled`. Without it a server writes as `bot`, and the
  command line, Claude Code and Pi write as `local`.
- `confirm`: `never` | `interactive`. Without it a server never asks and the others ask first; a
  shell that cannot ask writes nothing.
- `attribution: none` (default): commits and pull requests name no person and carry no query text.
  With `credit` and `mode: bot`, a commit carries a `Contributed-by: <label>` trailer, where the label
  is the caller's token label.
- `automerge: derived-only` (default): auto-merge is requested only for changes that are all
  re-derived facts, and only if the repository allows auto-merge. Otherwise the pull request waits
  for a person. Who may merge is always decided by GitHub's own permissions.

Every pull request body carries a short report marked as the proposer's own; it is not the
independent check.

## Checklist for a real test repository

Use a throwaway repository with one concept whose fact is `derived` from a file in the same
repository (a `git` source on its default branch).

1. Create the repository, push the store, and set `write.mode: bot` and the credential.
2. Run `silica check-store` and `silica verify --all`: every fact is `re-derived`.
3. Change the source file on the default branch, so the fact drifts.
4. Run a lookup for the fact. Expect the live value, labelled `[VERIFIED: re-derived]`, and a
   `Store update: pr-opened <url>` line.
5. On GitHub: one branch `silica/<fact>-<hash>`, one commit, one pull request. The diff changes only
   the fact's value and the concept's `verified` stamp (and a `log.md` entry if `write.log` is on).
6. Run the same lookup again: no second branch or pull request; the same URL is reported.
7. Take away the token's _Pull requests_ permission and drift the fact again: the lookup still
   answers with the live value, and the store update says it was not updated.
8. Under `attribution: none`, check that no commit, pull request or comment names a person or
   contains the query. Under `credit`, check the trailer is present.
9. If the repository allows auto-merge, turn on `automerge: derived-only` and repeat step 3: the pull
   request is created with auto-merge requested. If it does not, it simply waits for review.
10. Delete the branch and close the pull request when done.
