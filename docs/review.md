# Checking and merging store changes

Silica proposes a change to a store as a pull request. Whether that change is fit to merge is decided
by one check, `silica verify-pr`, which can run in three places. All three run the same code and
give the same report. Who may merge is always decided by the forge's own permissions, never by Silica.

## The check

```sh
silica verify-pr --base <rev> --head <rev> [--repo <dir>] [--prefix <dir>] [--markdown <file>] [--json]
```

It reads the store at both revisions from git and:

1. finds the facts the change adds or alters. A change to a concept's text, to frontmatter other than
   Silica's own keys, to a file that is not a concept, or a new or removed concept is **outside a fact**
   and needs a person. A new note in the folder the base revision's policy makes notes in, whose
   only facts are attested and that is exactly what Silica writes from them, is not outside its facts
   ([authoring.md](authoring.md)); an attested fact never makes a change eligible to merge itself;
2. derives each changed fact again from its source, with no cache, and gives it one result:
   `pass-rederived`, `pass-pinned`, `attested`, `fail`, or `outside-fact`;
3. checks every commit message of the change for names, addresses and identity trailers (the privacy
   rules of the store's `attribution` setting).

The exit code is 0 unless a fact fails or a commit message breaks the privacy rules. The report is
printed as markdown (or JSON with `--json`). `automergeEligible` is true only when every changed fact is
`pass-rederived` and nothing changed outside a fact; the label is then `silica:auto`, otherwise
`silica:needs-human`. The check itself never merges anything.

A `git` or `file` source that points into the store's own repository (a store that cites its own data
files) is read from the head revision, so a change that edits a data file and the facts derived from it
together can pass before it is merged.

## Three places to run it (`write.gate` in the store's `.silica/config.yaml`)

| `gate`             | Who runs the check                              | Who merges                                                                                                                      | Needs                           |
| ------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `manual` (default) | A person: `silica review <pr>` on their machine | The person, in the web UI or with `silica review <pr> --merge`                                                                  | `gh`, or a token                |
| `reviewer`         | A Silica process: `silica review --watch`       | The reviewer, for changes fit to merge when `write.automerge` allows and its credential has merge rights; everything else waits | API access only                 |
| `ci`               | The action in `action/action.yml`               | Forge auto-merge or a person                                                                                                    | CI minutes; optionally rulesets |

None of them depends on a paid forge feature. Where the forge offers required checks or rulesets, the
recommended setup is to require the check, require code-owner review for changes labelled
`silica:needs-human`, and keep the bot off the bypass list. Silica does not enforce this.

### Manual

```sh
silica review 12                 # print the report
silica review 12 --post          # also publish it: a comment, a commit status and a label
silica review 12 --approve       # approve (refused if the check failed)
silica review 12 --merge         # merge, only if the change is fit to merge
silica review 12 --merge --override "owner confirmed the new limit"
```

`--merge` refuses a change that failed or needs a person unless `--override` gives a reason; the reason
is written to the pull request before anything is merged. The forge can still refuse the merge, and
Silica reports that (GitLab: see `docs/gitlab.md`). The command uses the GitHub API with `SILICA_GITHUB_TOKEN` or `GITHUB_TOKEN` when
one is set, and the `gh` command otherwise. Run it from a clone of the store repository.

### Reviewer process

```sh
silica review --watch --merge --interval 120
```

Each pass looks at the open pull requests whose branch starts with `silica/`, runs the check once per
head commit, publishes the report, and merges the changes that are fit to merge. A head commit that
already has a report is left alone, so restarting or running two reviewers does not repeat work.
`--once` makes a single pass (for cron). It never merges over a failed check. For independence, give the
reviewer a different credential from the proposing bot; when one identity both proposes and merges,
`write.automerge: derived-only` still limits merging to fully re-derived changes.

### CI

```yaml
on: pull_request
jobs:
  silica:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/checkout@v4
        with: { repository: castellotti/silica, path: .silica-src }
      - uses: ./.silica-src/action
        with: { silica-ref: .silica-src }
```

The action publishes the report as the job summary and sets the outputs `ok`, `automerge-eligible` and
`label`. Nothing in it is required: the manual and reviewer runners give the same result without CI.
