# Store author guide

A Silica store is a directory of markdown files, usually a git repository. The files follow the
Open Knowledge Format (OKF): a concept is a markdown file with YAML frontmatter. Silica adds one
frontmatter key, `x-silica`, that says which parts of a concept are facts and where each one comes
from. A store can also be an Obsidian vault, where Silica's data lives in a sidecar file instead
([obsidian.md](obsidian.md)).

## The fact model

A **fact** is one place in a concept (a _locus_) that Silica can check against a _source_:

```yaml
x-silica:
  v: 1
  sources: # recipes: where the text is read from
    readme: { kind: file, path: snapshots/service-a/README.md }
  facts:
    - id: port # the fact key is <concept>#port
      at: { field: port } # where in the concept the value sits
      source: readme # which recipe
      mode: derived # how it is checked
      extract: { kind: md-section, heading: Running locally } # which part of the source
```

**Locus** (`at`): `{ field: name }` is a frontmatter field; `{ section: Heading }` is the text
under a heading of the concept; `{ codeblock: { section: Heading, index: 0 } }` is a code block in
a section; `{ body: true }` is the whole body. A locus that holds the placeholder `_Not found._` is
a known gap, not an answer.

**Source recipe** (`sources.<id>`): `{ kind: file, path }` (a path in the store or a snapshot
directory), `{ kind: git, repo, ref?, path }` (an https git repository), `{ kind: http, url }` (a
web page), or `{ kind: attested }` (a person's word). A fact reaches a source only if the store's
`sources.allow` lists it (below).

**Extractor** (`extract`): picks the region of the source the fact is compared with.

| kind           | picks                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `whole`        | the whole text                                                                                            |
| `md-section`   | the text under a heading (`heading`, optional `level`)                                                    |
| `md-codeblock` | a code block under a heading (`heading`, `index`)                                                         |
| `json-pointer` | a value in JSON or YAML (`pointer`, e.g. `/server/port`)                                                  |
| `text-between` | the text between two literal strings (`start`, `end`)                                                     |
| `regex`        | a pattern (`pattern`, optional `group`, `flags`); off unless the store sets `sources.allowRegexExtractor` |

No extractor uses line numbers: a source that gains a paragraph above the region does not break
the fact.

**Mode** (`mode`) decides how strongly a fact can be checked:

| mode       | the fact                         | checked by                                                                   | best result  |
| ---------- | -------------------------------- | ---------------------------------------------------------------------------- | ------------ |
| `derived`  | is a copy of the source region   | comparing it with the region, after normalising whitespace and footnotes     | `re-derived` |
| `pinned`   | is prose about the source region | a _pin_ (below) and, if the source moved, a check that its terms still occur | `unchanged`  |
| `attested` | is a person's word               | the attestation's expiry date, no source read                                | `attested`   |

A fact with no mode is served, labelled unverified.

**Pins.** `silica pin <fact-key>… | --all` records what the source looked like: a hash of the
region, the revision, the time, and a fingerprint of the fact. While the source has not moved a
check answers `unchanged` without comparing text. A prose fact is pinned only if it has at least
one checkable term (a number, version, name, identifier, path, host or quantity) and every term
occurs in the region. Run `silica pin --all --write` to write pins; nothing is committed.

**Attestation** (`mode: attested`) needs `attest: { by: "human:<id>", at, expires }`. It is a claim
that a person vouched for the fact until `expires`, nothing more; a store accepts attested
submissions only if it sets `sources.allowAttestedSubmissions`.

An attestation may also say where and how the person said it, so a reader can go back to it:

- `ref`: where it was said, as the client names it: a URL or an opaque reference, one line, at most
  500 characters. Silica **never fetches it**: it is provenance, not a source, and it does not make
  the fact checked. While the attestation holds, a lookup's verdict names it ("said at …").
- `said`: the person's own words, as given, at most 2,000 characters. Useful when the fact's value is
  a tidied version of what they said; leave it out when the value already is their words. It is
  stored **verbatim** in the concept, and the pull request quotes it.

Both are optional, and an attestation without them is as valid as before. A submission with either
must have an attested source.

An attested submission does not add Silica's `verified` stamp to the concept, since nothing was
checked against a source; a new note carries the `generated` stamp only. (Before, it did, which a
reader of the file could take for a check.)

**Lapsing.** An attestation is a stand-in for a check, so it ends: on its `expires` date the fact is
served as unverified (`expired`) and a lookup that finds it records a gap. Nothing is deleted, and a
lookup does not renew it: a person renews it by submitting it again with a later date (a renewed
attestation is a change, proposed like any other). So that this does not come as a surprise, a
lookup marks an attestation that lapses within 30 days (`[ATTESTED until 2027-01-10T00:00:00Z, lapses
in 9 days]`, and `attestLapsesInDays` in JSON), and `silica status` and `silica_status` count each
store's attested facts, how many lapse within 30 days, and how many have lapsed. What a person
says that a source could confirm is better submitted with that source: it is then checked on every
lookup and never lapses.

**Notes.** In a store with `teach.folder`, an attested submission may make a new concept instead of
adding to one: give no target and a `title`, and the note is `<folder>/<slug of the title>` (with
`-2`, `-3`, … when that is taken); or name a concept inside the folder that does not exist yet. The
note has `type: Note`, the title as given, optional `tags` (at most 8), and the value under its
title as its one fact, attested. Only an attested submission makes a note, and only inside the
folder; anything else must exist, as before. A submission that answers a gap may make the note too.
A note is never made where the store would not read it: a reserved name (`index`, `log`) is
numbered (`index-2`), and a hidden or excluded place is refused. In an Obsidian vault the folder must
be inside the part of the vault Silica serves. The free name is chosen from what the store holds now:
two notes with the same title proposed before either is merged both take the same name, and the
second pull request conflicts; give it another title.

`silica verify-pr` takes a new note as a change inside its facts only where the base revision's
policy makes notes there (`teach.folder`, attested submissions allowed, `attribution: credit`), every
fact is a valid attestation, and the file is exactly what Silica writes from them (type `Note`, the
title, valid tags, no description, no other source); anything else in a new concept is left to a
person. A person's word never makes a change eligible to merge itself. This holds for OKF stores; in
an Obsidian vault the facts live in the sidecar, which `verify-pr` always leaves to a person.

**From the command line**, `silica teach` records a person's word:

```sh
silica teach "The build server is in the second rack." --title "Build server" --as alex \
  --ref chat://team-notes/42 --tags infra
silica teach "Deploys freeze on Fridays." --about services/service-a --title "Deploy freeze" \
  --as alex --expires 2027-03-01
```

`--about` names the concept to add to, or the fact to correct; without it, `--title` starts a note.
`--as` names the person (`human:<label>`), `--ref` where they said it, `--said` their own words, and
`--expires` the end date, which the store's `teach.expiresDays` may supply. The output says which
concept the statement went to and what was proposed (a pull request, or the recipe). It is
`silica submit --attested` with a shorter form; the same store settings apply.

What each level shows, and what it cannot, is in [limitations.md](limitations.md): read it before
you trust a `terms-present` result.

### Provenance

Cite the source in the text with a footnote (`[^config]`) and list it under `sources` in the
frontmatter (`id`, `resource`, `title`). Footnotes are stripped before a fact is compared with
its source; a `derived` copy of a source that has footnotes of its own also matches, with the
source's footnotes stripped too.

## The store's policy

`.silica/config.yaml` at the root of the store holds the policy. Everything has a default; an
unknown key is an error.

```yaml
format: okf # or obsidian
role: store # or directory (a catalogue of other stores)
title: Team notes
sources:
  allow: # nothing is read unless it matches a rule
    - { kind: file, path: snapshots }
    - { kind: git, host: git.example.com, repo: "team-x/*" }
    - { kind: http, host: docs.example.com }
  maxAge: { file: 0s, git: 5m, http: 15m } # how long a verdict may be reused
  allowRegexExtractor: false
  allowAttestedSubmissions: false
write:
  mode: disabled # bot | local | recipe | disabled
  attribution: none # none | credit
  confirm: never # never | interactive
  automerge: derived-only # derived-only | never
  gate: manual # manual | reviewer | ci
  log: false # also add an entry to log.md for each change
research: { inline: false }
teach: # optional: what a person may teach the store
  folder: notes # where new notes are made
  expiresDays: 180 # how long a person's word lasts when no end is given (1-366)
exclude: [drafts/] # paths Silica never reads
```

- **`sources.allow`** is the most the store may read. A deployment can narrow it further with
  `egress.allow` ([deployment.md](deployment.md)). Anything not listed is never fetched, so a source
  that is not allowed ends as `unverified (source-not-allowed)`.
- **`write.mode`** decides what Silica may do with a change. Left out, the shell's default applies
  (`bot` on a network service, `local` in the CLI, Claude Code and Pi); `silica init` sets `disabled`. `disabled`: nothing is proposed.
  `recipe`: Silica only describes the change for a client to make. `local`: it commits the change on a
  branch in a separate worktree, pushes it with your own git credentials and opens a pull request
  with `gh` if that is installed. `bot`: it opens a pull request (GitHub) or merge request
  (GitLab) with a token ([github-writer.md](github-writer.md), [gitlab.md](gitlab.md)).
- **`write.attribution`**: with `none`, no name, e-mail address or contributor label reaches a
  commit or a pull request. With `credit`, the caller's label is credited.
- **`write.automerge`** and **`write.gate`**: whether a change that passes the check may merge
  itself, and where the check runs ([review.md](review.md)). Who may merge is always the forge's
  decision, never Silica's.
- **`teach`**: what a person may teach the store through an attested submission (it adds no
  permission of its own: the store must still set `sources.allowAttestedSubmissions` and
  `write.attribution: credit`, and the caller must be labelled). With `teach.folder`, a person's
  word may start a **note**, a new concept of its own (below). With `teach.expiresDays`, an
  attestation that names no end lasts that many days (whole days, UTC); the longest is still 366.
  Left out, an attested submission adds to an existing concept only and must say when it ends.
- **`research.inline`**: whether a lookup that finds a gap may ask the configured research adapter
  for a value ([research.md](research.md)). A proposed value is checked against its source like any
  other contribution.

## Checking your store

```sh
silica check-store      # OKF and Silica rules; exit code 1 on errors
silica verify --all     # every fact against its source; lists what could not be checked, by reason
silica pin --all        # the pins that would be written
silica generate generate.yaml --write   # propose concepts from declared sources, with pins
```

`silica verify-pr` checks a change to a store before it merges ([review.md](review.md)): it derives
each changed fact again from its source, and fails the change if one no longer matches or if a
commit message carries a name or address the store's attribution setting forbids.
