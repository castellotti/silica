# Silica over an Obsidian vault

`packages/store-obsidian` lets a store be an Obsidian-style vault of notes instead of an OKF bundle.
Lookup, verification, repair, pinning and the submit gate work as they do for a bundle. What differs is
where Silica keeps its own data: **nothing of Silica's goes into your notes**. The notes stay what you
wrote; Silica's facts, source recipes and pins live in one JSON file beside them.

## Choosing the format

A store directory is read as a vault when

- its `.silica/config.yaml` says `format: obsidian`, or
- it has no such setting and the directory holds `.obsidian/` (Obsidian's own folder) or
  `.claude-obsidian.json` (the marker file of a claude-obsidian vault).

`format: okf` in the store config wins over the markers, so an OKF bundle opened in Obsidian stays a
bundle. Everything else about the store config (`sources.allow`, `write`, `exclude`, ...) is the same
as for a bundle.

## What is read

- Every `.md` file of the vault, except files in dot-directories (`.obsidian/`, `.raw/`,
  `.vault-meta/`, `.silica/`, `.git/`), the top-level `inbox/` folder and paths listed in `exclude`.
- In a claude-obsidian vault (the marker file and a `wiki/` folder both exist) only `wiki/` is read.
- A note whose frontmatter says `type: meta` (claude-obsidian's index, log and hot cache) is
  navigation and is never served.
- The concept id of a note is its vault-relative path without `.md`, spaces and capitals included
  (`Notes/Service A`), and a fact key is `<concept id>#<fact id>`.
- Frontmatter is optional and is read flat. `title` (else the first `#` heading, else the file name),
  `tags`, `aliases` and `description` help search. A note whose frontmatter cannot be read is still
  served, with a warning from `silica check-store`.
- A note the sidecar says nothing about is served as one fact holding its whole body, with no
  source, as unverified background. Declare facts to make parts of it checkable.
- A wikilink is served as the words a reader sees: the alias in `[[Target|Alias]]`, else the note name
  (the last segment of a path), with `#heading` and `^block` anchors dropped. Links inside code are left
  as they are. A claim is checked against those words, never against the link syntax.

## The sidecar: `.silica/facts.json`

```json
{
  "v": 1,
  "notes": {
    "Notes/Service A": {
      "sources": { "readme": { "kind": "file", "path": "snapshots/README.markdown" } },
      "refs": [{ "id": "readme", "resource": "snapshots/README.markdown", "title": "README" }],
      "facts": [
        {
          "id": "run-locally",
          "at": { "section": "Run Locally" },
          "source": "readme",
          "mode": "derived",
          "extract": { "kind": "md-section", "heading": "Running locally" }
        },
        {
          "id": "port",
          "at": { "field": "port" },
          "source": "config",
          "mode": "derived",
          "extract": { "kind": "json-pointer", "pointer": "/server/port" }
        }
      ],
      "verified": { "by": "process:silica/0.0.0", "at": "2026-11-12T09:00:00Z" }
    }
  }
}
```

An entry is keyed by the note's concept id. `sources` and `facts` are what an OKF concept holds under
`x-silica` (see the README for fact entries, loci, modes and extractors); `refs` is OKF's `sources[]`
(the human-readable citation of each source id); `generated` and `verified` record who wrote or last
checked the entry and when. Keys Silica does not know are kept as they are. The file is written as
two-space JSON with notes in path order, so a change shows up as a small diff, and it is rewritten only
when its content changes.

A fact's locus is as in a bundle: a `section` (the content under a heading, up to the next heading of
the same or a higher level), a `codeblock` of a section, a frontmatter `field`, or the whole `body`.
Section names are the heading text, not the wikilink form.

## What Silica writes

A repair, a pin or an accepted submission produces file edits, which a writer turns into a branch and
a pull request (`write.mode` in the store config). For a vault the edits are:

- The **note**: only the content of the fact's section, code block or frontmatter field is replaced.
  The heading, the blank lines around it, every other section, the rest of the frontmatter, links,
  block ids, callouts and line endings stay byte for byte. A new fact in a section that does not exist
  adds that section after the last one. A new note (`create-concept`) gets `title` and `type` (and
  `description`) as flat frontmatter and a `#` title.
- The **sidecar**: the fact entry, the source recipe and reference, and the `verified` stamp.

Every change is read back before it is handed out; one that would not read back as asked is an error.

What Silica does **not** do in a vault: it does not add footnote markers or definitions to notes (the
reference is in `refs`), does not bump `updated` or any other frontmatter field, does not write
`log.md` (the `write.log` setting has no effect), and does not touch `index.md`.

## Where a vault differs from a bundle (lossy points)

|                         | OKF bundle                                               | Vault                                                                                                         |
| ----------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Silica's data           | `x-silica` and `sources[]` in each concept's frontmatter | `.silica/facts.json`                                                                                          |
| Provenance in the text  | `[^id]` footnotes                                        | none (see `refs`)                                                                                             |
| Timestamps              | full ISO datetimes with offset in frontmatter            | in the sidecar only; the notes' `created` / `updated` are dates and are not touched                           |
| `type`                  | free-form, required                                      | optional; read for `meta` only; a new note gets the type the change names, not mapped to a vault's vocabulary |
| `status`, `stale_after` | OKF fields                                               | not read                                                                                                      |
| `verified` list         | one entry per actor                                      | one entry, the latest                                                                                         |
| Links                   | markdown links                                           | wikilinks, read as their visible words                                                                        |
| `index.md`, `log.md`    | reserved files, checked                                  | ordinary notes                                                                                                |
| Directory role          | supported                                                | not supported (`role: directory` is ignored, with a warning)                                                  |

## Checking a vault

`silica check-store [dir]` reports, besides the usual store and fact checks: a sidecar that is not
valid JSON (error), a sidecar entry for a note that is not in the vault (warning), notes that share a
name so a wikilink to either is ambiguous (warning), and frontmatter that cannot be read (warning).

## Not yet supported

- `silica verify-pr` and `silica review` replay a change with the OKF writer and so read a vault
  pull request as a bundle. Use `silica verify` on the checked-out branch instead.
- `silica generate` (scanners that create notes from files) has not been tried against a vault.
- Obsidian canvases, embeds as sources, and Dataview fields are not read.
