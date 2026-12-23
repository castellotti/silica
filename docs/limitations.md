# What a Silica check does and does not establish

Silica compares a fact in a knowledge store with the source it names. It does not know whether
the fact is true. This page says what each result shows, then reports a benchmark of how often the
checks accept a fact the source does not support. The numbers are small-sample and synthetic; read
the [caveats](#caveats) before quoting them.

## What each level shows

| level           | what happened                                                                                                                                                            | what it shows                              | what it does not show                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `re-derived`    | The fact is a copy of the source region, fetched now, and equal to it after normalisation.                                                                               | The store says what the source says today. | That the source is right, or that the source's wording means what a reader assumes.                                                                  |
| `unchanged`     | The fact was pinned to a source revision, and the source is at that revision (or the region hashes the same).                                                            | Nothing changed since the pin.             | Anything about the claim: the pin was made when the fact was written, and is trusted from then. A fact that was wrong when pinned stays `unchanged`. |
| `terms-present` | The source changed since the pin, and every checkable term of the fact (numbers, versions, names, identifiers, paths, hosts, quantities) still occurs in the new region. | The words and figures are still there.     | Negation, attribution, units attached to other things, and meaning. It is reported as unverified (`stale`) and never counts as verified.             |
| `attested`      | A person vouched for the fact until a date.                                                                                                                              | A named person made that claim.            | Any comparison with a source.                                                                                                                        |
| `unverified`    | The check failed, or could not run: `drifted`, `stale`, `expired`, `no-source`, `extract-failed`, `source-unreachable`, `source-not-allowed`, `deadline`.                | Why nothing was confirmed.                 | Whether the fact is wrong.                                                                                                                           |

A fact the verifier cannot check is never shown as verified: a missing fetcher, an unreachable
source, a source outside the allowlist, a deadline, or an unexpected error all end as `unverified`.

An attested fact, and a note a person taught, is only as good as that person's word. Silica records
who said it, when, where and in what words, and checks only that the attestation is well formed and
has not lapsed; nothing compares it with the world in between. If it goes stale before its date,
nothing notices. It lapses on that date and is served as `unverified` (`expired`) until a person
renews it; a lookup marks it in the 30 days before.

## The benchmark

`npm run bench` scores the real verifier against 90 labelled fact and source pairs and writes
[`bench/RESULTS.md`](../bench/RESULTS.md). A test fails if the committed results differ from a fresh
run.

**Method.** Each case is an invented fact, the source region it was written from (`was`), and the
source as it is now. A hand-assigned label says how the fact relates to the source now:

| label             | cases | meaning                                                                                                                                    |
| ----------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------ |
| supported         |    24 | The source still says it: verbatim, reformatted, reworded or extended, or the fact is a paraphrase.                                        |
| value-changed     |    18 | The source now states a different number, version, unit or name; in 5 cases it still mentions the old value ("changed from 8787 to 9090"). |
| negated           |    14 | The source now says the opposite.                                                                                                          |
| wrong-attribution |    14 | The source says the same thing about another subject or person.                                                                            |
| source-moved      |    12 | The heading was renamed, the text moved to another section, or the section was removed.                                                    |
| source-gone       |     8 | The source cannot be fetched, or answers with an error page.                                                                               |

Two ways of checking are scored, with the real `verifyFact` and `buildPin` and an in-memory source:

- **derived**: the fact is a verbatim copy and is compared with the source region exactly;
- **pinned**: the fact is prose, pinned to the source as it was; the source has since changed, so the
  pin cannot vouch for it and the term check runs.

A fact counts as _accepted_ when the verdict is `re-derived`, `unchanged` or `terms-present`.

**Results** (sample sizes are in the table; intervals are 95% Wilson intervals):

|                                                                         | derived                | pinned                   |
| ----------------------------------------------------------------------- | ---------------------- | ------------------------ |
| supported facts accepted                                                | 10 of 24 (42%; 24–61%) | 21 of 21 (100%; 85–100%) |
| contradicted facts accepted (value-changed, negated, wrong-attribution) | 0 of 46 (0%; 0–8%)     | 21 of 34 (62%; 45–76%)   |
| moved or unreachable sources accepted                                   | 0 of 20                | 0 of 20                  |
| facts that could not be checked this way                                | 0                      | 15 of 90                 |

What the rows show:

- **Derived mode accepted no contradicted fact**, and paid for it: it accepts verbatim copies and
  differences in whitespace only (8 verbatim and 2 whitespace-only of the 24 supported cases). The
  other 14, which include 4 paraphrased facts and 4 reformattings that add markup or change line
  breaks, are reported as `drifted`: by design, derived mode cannot accept a fact that is not a
  copy. That is the intended trade (a person looks at those), and the 42% reflects this mix of
  cases, not a rate to expect.
- **The term check accepts most contradicted facts that keep the same words.** Of the cases it
  could check: all 13 wrong-attribution cases, all 3 negated ones, and the 5 value-changed cases
  where the old value is still mentioned. It rejected the value-changed cases whose old figure no
  longer occurs (13 of 13), and every moved or missing source (20 of 20; the fact in a moved case
  may still be true, but the check cannot find it).
- **The pinned 100% is mostly `unchanged`.** In 12 of the 21 supported cases the source did not
  change, so the pin still matched; only 9 supported cases exercised the term check.
- **Most negated facts cannot be pinned at all**: 11 of 14 negated cases have no checkable term (a
  sentence such as "Uploads are encrypted at rest." contains no number, name or identifier), so
  prose like that can only be checked in derived mode or attested.

## Caveats

- **Synthetic.** The texts were written for the benchmark. Real documents are longer, messier and
  full of the near-misses (a changelog beside the figure, a table with several versions) that fool
  a term check more than these short passages do. Real-world rates will differ, in either
  direction. Treat the numbers as showing what kinds of change a check can and cannot see, not as
  a rate to expect.
- **Small samples.** The intervals are wide; a subgroup of 3 or 5 cases supports no more than "it
  happened". The 90 cases are not a random sample of anything.
- **Labelled by the author.** One person assigned the labels, from the text. The cases were written
  to cover kinds of change, including ones a term check is known to miss, so the counts per kind
  (for example the 5 "old value still mentioned" cases) are chosen, not observed. Borderline
  labels (a partial negation, a change of week, a value true of one of two subjects) are a
  judgement call.
- **The selection of failure types is mine.** Other kinds of change (a table cell, a code block
  changing meaning, a source that is itself wrong, a source that is out of date but unchanged) are
  not measured. A fact that is false at the source is checked as true.
- **Only the deterministic checks are scored.** Nothing here uses a model, and the research
  adapter (which proposes new values) is not part of the benchmark.

## Practical reading

- A `re-derived` fact is as good as its source. Prefer it for figures, versions, names and settings.
- An `unchanged` fact is as good as it was when it was pinned.
- A `terms-present` fact needs a person. Silica says so by reporting it as unverified.
- Prose with no figures is the weakest case: it cannot be pinned usefully, so write the figure into
  the fact, split the claim, or have a person attest it.
