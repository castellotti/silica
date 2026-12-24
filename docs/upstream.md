# Upstream proposals

A fact a person taught Silica (an attested fact, see [authoring.md](authoring.md)) is only their
word, and it lapses. Often the thing it is about has its own documentation: a service's README, a
design note in a repository. The lasting fix is to change that documentation. Then the store's
fact can be checked against it like any other source, and it no longer rests on someone's word.

Silica can propose that change. The caller, for example an agent in a session with the person,
writes the text of one markdown section and shows it to the person. Once the person confirms it,
the caller hands it to Silica, which proposes it as a pull or merge request to that repository.
Silica writes none of the text, and it proposes the change only if the section holds the fact's
value. A change that does not hold the value could never be used to check the fact.

## Configuration

Upstream proposals are off unless the deployment file lists the repositories that may receive
them:

```yaml
# silica.config.yaml
upstream:
  repos:
    - repo: https://git.example.com/team/service-b # the repository's https URL
      writer: gitlab # local-git | github | gitlab
      base: main # optional: the branch to read and propose to
    - repo: https://github.com/example/service-a
      writer: github
    - repo: https://git.example.com/team/service-c
      writer: local-git
      checkout: /work/service-c # local-git only: the root of a clone whose origin is repo
```

- **`repo`** is compared by host and path, so `…/service-b.git` and the ssh form of the same
  repository name the same entry. It must be an https URL because Silica reads the file with its
  git fetcher, which reads https remotes only.
- **The writers are the store writers**, with the same credentials:
  - `github` uses `credentials.github`, and its repository must be on github.com.
  - `gitlab` uses `credentials.gitlab`. The host must be gitlab.com or one that
    `credentials.gitlab.hosts` lists.
  - `local-git` pushes from the checkout with your own git credentials and opens the pull request
    with `gh` when it is signed in. Silica refuses to use a checkout whose `origin` is a different
    repository, whether it fetches from it or pushes to it (`pushurl`, `insteadOf`). Host and
    path must match, and so must the port when both remotes use https or both use ssh.
- **The deployment's `egress.allow`** still applies. A repository outside it is never read. The
  store's own `sources.allow` does not apply here, because the file is not a source of the store
  (yet).
- **The store's write policy** still applies, with the repository's writer in place of the
  store's `write.mode`:
  - A store that does not write (`write.mode: disabled`) proposes nothing upstream either.
  - A read-only Silica (a harness plugin's hooks) never proposes.
  - With `write.confirm: interactive`, the person confirms the change before anything is pushed.
    Pi shows a dialog naming the repository, the branch and the diff. In Claude Code the approval
    of the tool call is the confirmation. Running `silica propose` counts as the confirmation,
    since the command spells out the fact, the repository, the file and the text. A shell that
    cannot ask (`silica mcp --stdio` without `--shell claude-code`) refuses.

`silica status` lists the repositories. `silica_status` gives only their number, since a network
service tells its callers no paths.

## Proposing

```sh
silica propose services/service-b#port \
  --repo https://git.example.com/team/service-b --path README.md \
  --append "Port" --text "The service listens on port 9090."
```

Over MCP, the same call is `silica_propose`:

```json
{
  "fact": "services/service-b#port",
  "target": { "repo": "https://git.example.com/team/service-b", "path": "README.md" },
  "edit": {
    "kind": "append-section",
    "heading": "Port",
    "text": "The service listens on port 9090."
  }
}
```

The server offers this tool only when the deployment lists repositories.

- **`fact`** must be an attested fact of the store that has not lapsed. A checked fact is already
  backed by a source.
- **`target.path`** is a markdown file (`.md`), relative to the repository's root, with no `..`.
  `target.ref` names the branch to read and propose to, in place of the configured `base` (default:
  the repository's default branch).
- **`store`** names the store, by default the first one.
- **The edit** is one of two kinds:
  - `append-section` adds a section at the end of the file. `level` defaults to 2 (`##`). A file
    that already has a section of that name at that level is refused: replace it instead.
  - `replace-section` replaces the text under an existing heading, up to its first subsection.
    Subsections are kept. Where the heading appears more than once, give its `level`. If the
    heading is still not unique, the edit is refused. The last section of a file runs to its end,
    so a footer after it is part of that section. A section that holds link or footnote
    definitions (`[label]: …`) is refused, because other sections may use them.

Silica reads the file at that branch, applies the edit, and checks two things. First, the edit
changes nothing else: every other heading stays as it was, so text that would open a heading or
an unclosed code block is refused. So is text that opens an HTML comment without closing it, or
that defines a link or footnote, because either could change what other sections show. Appending
to a file that ends inside an open comment is refused too. The lines the edit keeps keep their own
line endings, new lines end as the file's first line does, and a leading byte order mark is kept. Second, the same gate that checks a submission must find the
fact's value in the edited section, either exactly (`derived`) or with every checkable term present
(`pinned`). If it does not, the answer names the missing terms and nothing is proposed.

The change goes out on Silica's own branch, `silica/upstream-<fact>-<hash>`, never on the default
branch. The branch is named from the fact, the repository, the branch it targets, the file and the
edit. Asking again gives the same branch, and the open request is returned rather than a second
one. The same edit proposed into another branch gets a branch of its own. The request is
titled "Record: <fact>". Its body says:

- that the change records a person's word;
- who it was, only where the store credits contributors (`write.attribution: credit`);
- when they said it, until when, where (`ref`) and in what words (`said`, quoted as code);
- that the text was written by whoever proposed the change, from the fact the person attested;
- that Silica checked only that the section holds the value;
- which store fact it is about.

Auto-merge is never requested: a person reads and merges it.

Silica keeps where it proposed the fact in its state directory (`upstream.json`: the repository,
file, section, branch and link). Losing the state loses only that record. The proposal itself
is unaffected.

## Promotion

Once the proposal is merged, the file holds the fact's value, and the store's fact can be checked
against it instead of resting on the person's word:

```sh
silica promote services/service-b#port
```

Over MCP the call is `silica_promote { fact, source?, extract?, store? }`. Without a source, Silica
looks where it proposed the fact: the repository's file at the branch it proposed to (a git source),
read with the section it proposed (an `md-section` extractor). Give `source` and `extract` to look
somewhere else, for example a file the fact was documented in without a proposal.

Silica reads the source itself and runs the same gate as a submission on the fact's value. If the
value is not there yet, for example because the change is not merged, nothing changes and the answer
says what is missing. If it is there, the store's writer proposes the change, like any submission:

- the fact becomes `derived` or `pinned`, checked against the source from now on (with its pin);
- its `attest` block is removed;
- the store's `sources` gains the source (a source the concept already lists keeps its name), and
  the fact's section cites it with a footnote instead of the person's word: the old reference goes,
  and its footnote definition too once nothing else in the file refers to it. The `sources` entry
  of the person's word stays, since `sources` is only ever added to;
- where the person said it (the attestation's `ref`) is kept in the proposal's description and the
  store's log entry, not in the source's footnote, which other facts may come to cite.

The source must be on the store's `sources.allow` (and the deployment's `egress.allow`). Upstream
repositories are not added to it: they are where Silica proposes changes, not what a store trusts.
A source that is not allowed is refused with `source-not-allowed`, and the answer gives the narrowest
rule that would allow it (for a git source, that repository's file). A person adds the rule to the
store's configuration; Silica never changes an allowlist.

`silica promote` runs under the store's write policy like `silica submit`: a store that asks first
(`write.confirm: interactive`) is not written to from the command line.

## Limits

- Only markdown sections. Other files, and edits that span sections, are not proposed.
- The text is the caller's. Silica checks that it holds the fact's value and changes nothing else
  in the file. Whether it is right is the person's word, as the attestation was.
- A person merges the change. Until then the store's fact stays attested and lapses on its date.
  Promoting it is a second change, to the store, which a person also reads before it is merged.
