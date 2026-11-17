# GitLab

Silica proposes store changes to GitLab the way it does to GitHub: a branch, one commit and a merge
request. Which forge is used follows the store's `origin` (or its `remote`): `gitlab.com`, or a
self-managed host you name. There is no separate write mode; `write.mode: bot` is used for both.

## Credentials

```yaml
# silica.config.yaml
credentials:
  gitlab: { tokenEnv: SILICA_GITLAB_TOKEN, hosts: [git.example.com] } # hosts: self-managed only
```

A project, group or personal access token with the `api` scope; the role needs to push branches and
open merge requests (Developer). The config names the variable and never holds the token. There is no
GitLab equivalent of a GitHub App.

## What the writer does

1. Returns the open merge request for the branch if one exists, and writes nothing.
2. Checks each file on the base still matches the copy the change was made on.
3. Makes one commit on a branch started at the base commit (`start_sha`, `force`): a stale branch of
   the same name is Silica's own and is moved.
4. Opens a merge request (source branch removed on merge).
5. With `automerge: derived-only` and a fully re-derived change, requests _merge when pipeline
   succeeds_ (squash), only once the merge request has a head pipeline; without one GitLab would merge
   at once, so the merge request waits for a person instead.

## Reviewing: `silica review`

On a GitLab remote, `silica review <iid>` (and `--watch`) uses the REST API when `SILICA_GITLAB_TOKEN`
or `GITLAB_TOKEN` is set, else the `glab` command (`--glab <path>` names it). Self-managed hosts are read
from `SILICA_GITLAB_HOSTS` (comma separated). Differences from GitHub: an approval carries no text (the
report is the comment); the status is a commit status named `silica/verify-pr`; labels are set on the
merge request.

## CI

`ci/gitlab-ci.yml` is an optional job that runs `silica verify-pr` on merge requests and keeps the
report as an artifact. Include or copy it; nothing depends on it.

## Tiers

| Gate       | Needs                                              |
| ---------- | -------------------------------------------------- |
| `manual`   | `glab` login, or a token                           |
| `reviewer` | API token (a different one from the proposing bot) |
| `ci`       | `ci/gitlab-ci.yml`, CI minutes                     |

Not yet checked against a live GitLab: the writer and forge follow the documented v4 API and are
tested against a mock.
