// The submit gate (C.8): the only way new or corrected content enters a store from outside. Silica
// fetches the cited source itself and never trusts the submitter's copy; the value becomes a fact
// only if the source supports it, and the change goes out through the store's writer like a repair.

import {
  type Attest,
  type Attribution,
  assertRecordPrivate,
  attestWithoutTime,
  type ChangeSet,
  CONTRIBUTOR_LABEL,
  canonicalValue,
  checkTextPrivacy,
  claimedText,
  conceptIdProblem,
  type Extract,
  FACT_ID_PATTERN,
  type Fact,
  type FactKey,
  isSourcePermitted,
  MAX_ATTEST_DAYS,
  MAX_SUBMIT_VALUE,
  NOTE_TYPE,
  noteTagsProblem,
  PrivacyError,
  planFact,
  proposeSubmission,
  type RepairDeps,
  type SourceRecipe,
  type StoreUpdate,
  sha256Hex,
  slugOf,
  sourceResource,
  type Verdict,
  validateAttestRef,
  validateAttestSaid,
  validateExtract,
  validateSourceRecipe,
  wholeSeconds,
} from "@castellotti/core";
import { conceptPlaceProblem, RESERVED_FILES } from "@castellotti/store-okf";
import { fetchSource, type PinContext } from "./pin.ts";

export interface SubmitRequest {
  /** Store id; default: the first store. */
  store?: string;
  /** A fact key (`concept#fact`) to correct, or a concept id to add a fact to. */
  target?: string;
  /** The gap this answers; supplies the concept when `target` is absent. */
  gapId?: string;
  /** Name of the section a new fact gets; default: the heading the source's section has. */
  title?: string;
  value: string;
  source: unknown;
  extract?: unknown;
  /** For an attested value: when the attestation ends (a date). Needs `attribution: credit`. */
  attestExpires?: string;
  /** For an attested value: where the person said it (a URL or an opaque reference; never fetched). */
  ref?: string;
  /** For an attested value: the person's own words, stored verbatim. */
  said?: string;
  /** For a new note (an attested value in the store's `teach.folder`): its tags, at most 8. */
  tags?: string[];
  /** The caller's label, from the transport. */
  contributor?: string;
  deadlineMs?: number;
}

export type SubmitOutcome = "accepted" | "rejected" | "refused" | "no-change";

export type SubmitReason =
  | "invalid"
  | "no-target"
  | "unknown-target"
  | "source-not-allowed"
  | "attested-not-permitted"
  | "source-unreachable"
  | "extract-failed"
  | "no-terms"
  | "not-in-source"
  | "cannot-write";

const DAY_MS = 86_400_000;
/** The UTC date (YYYY-MM-DD) of a time in milliseconds. */
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** Text on one line: runs of whitespace made one space, and trimmed. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const sameRecipe = (a: unknown, b: unknown): boolean => canonicalValue(a) === canonicalValue(b);

export interface SubmitResult {
  store: string;
  outcome: SubmitOutcome;
  reason?: SubmitReason;
  /** One plain sentence. */
  detail: string;
  key?: string;
  /** How the fact is checked from now on. */
  mode?: "derived" | "pinned" | "attested";
  /** The level the new fact would get when checked at once. */
  level?: Verdict["level"];
  missingTerms?: string[];
  storeUpdate?: StoreUpdate;
}

export interface SubmitContext extends PinContext {
  write: RepairDeps["write"];
  repair: Omit<RepairDeps, "store" | "clock" | "adapter" | "write" | "contributor">;
  /** The caller may be credited (a bot writes and the store credits). */
  credit: boolean;
  gaps: {
    list(): Promise<Array<{ id: string; concept?: string }>>;
    set(id: string, status: "resolved" | "in-progress"): Promise<void>;
  };
  count(): Promise<void>;
  /** Whether the store has a concept of this id (a file), with facts or without. */
  conceptExists(id: string): Promise<boolean>;
}

const refuse = (
  store: string,
  outcome: SubmitOutcome,
  reason: SubmitReason,
  detail: string,
  extra: Partial<SubmitResult> = {},
): SubmitResult => ({ store, outcome, reason, detail, ...extra });

/** Text as one line of at most `max` characters, cut with an ellipsis. */
export function sentence(text: string, max = 300): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export async function submit(ctx: SubmitContext, request: SubmitRequest): Promise<SubmitResult> {
  const storeId = ctx.storeId;
  const invalid = (detail: string) => refuse(storeId, "rejected", "invalid", detail);

  // 1. The request itself: shape, size, privacy.
  if (typeof request.value !== "string" || request.value.trim() === "") {
    return invalid("The submission has no value.");
  }
  if (request.value.length > MAX_SUBMIT_VALUE) {
    return invalid(`The value is longer than ${MAX_SUBMIT_VALUE} characters.`);
  }
  const recipeCheck = validateSourceRecipe(request.source);
  if (!recipeCheck.ok) {
    return invalid(`The source is not valid: ${recipeCheck.errors[0]?.message ?? "unknown"}.`);
  }
  const recipe: SourceRecipe = recipeCheck.value;
  let given: Extract | undefined;
  if (request.extract !== undefined) {
    const e = validateExtract(request.extract);
    if (!e.ok) return invalid(`The extractor is not valid: ${e.errors[0]?.message ?? "unknown"}.`);
    given = e.value;
  }
  const config = ctx.store.config;
  const provenance = provenanceOf(request, recipe, config.write.attribution);
  if (typeof provenance === "string") return invalid(provenance);
  try {
    assertRecordPrivate(
      { value: request.value, source: recipe, target: request.target },
      "change",
      { attribution: config.write.attribution },
    );
  } catch (e) {
    if (e instanceof PrivacyError)
      return invalid("The submission holds text the store must not record.");
    throw e;
  }

  // A person's word: the store must take it, and know whose it is, before anything about the store
  // is looked at for it (so a caller it is refused to learns nothing of what the store holds).
  if (recipe.kind === "attested") {
    if (!config.sources.allowAttestedSubmissions) {
      return refuse(
        storeId,
        "refused",
        "attested-not-permitted",
        "This store does not take attested submissions.",
      );
    }
    if (config.write.attribution !== "credit" || request.contributor === undefined) {
      return refuse(
        storeId,
        "refused",
        "attested-not-permitted",
        "An attestation names who made it, so it needs a store that credits contributors and a labelled caller: a token's label, or the label the person set for themselves on a local server (silica mcp --stdio --as, or SILICA_AS) or in an extension's settings.",
      );
    }
    if (!CONTRIBUTOR_LABEL.test(request.contributor)) {
      return invalid("The contributor label is not one an attestation can carry.");
    }
  }

  // 2. The target: an existing fact to correct, or a concept to add one to.
  const snapshot = await ctx.okf.snapshot();
  let target = request.target;
  if (request.gapId !== undefined) {
    const gap = (await ctx.gaps.list()).find((g) => g.id === request.gapId);
    if (gap === undefined) return invalid(`The store has no gap ${sentence(request.gapId, 80)}.`);
    const gapConcept = target?.split("#")[0];
    if (target !== undefined && gap.concept !== undefined && gapConcept !== gap.concept) {
      return invalid("The gap is about a different concept than the target.");
    }
    target ??= gap.concept;
  }
  // A person's word may start a note of its own, where the store says where notes go.
  const folder = recipe.kind === "attested" ? config.teach?.folder : undefined;
  const taken = async (id: string) =>
    snapshot.listFacts().some((f) => f.concept === id) || (await ctx.conceptExists(id));
  const noteTitle = request.title === undefined ? undefined : oneLine(request.title);
  let note: { title: string } | undefined;
  if (target === undefined && folder !== undefined && noteTitle !== undefined) {
    note = { title: noteTitle };
    target = await freeNoteId(folder, note.title, taken);
  }
  if (target === undefined) {
    return refuse(
      storeId,
      "rejected",
      "no-target",
      folder !== undefined
        ? "Say where the value goes: a fact key to correct (concept#fact), a concept id to add a fact to, or a title for a new note."
        : "Say where the value goes: a fact key to correct (concept#fact), or a concept id to add a fact to.",
    );
  }
  const hash = target.indexOf("#");
  const isFact = hash >= 0;
  const existing = isFact ? snapshot.getFact(target as FactKey) : undefined;
  const concept = isFact ? target.slice(0, hash) : target;
  if (conceptIdProblem(concept) !== undefined) return invalid(`'${concept}' is not a concept id.`);
  const inConcept = snapshot.listFacts().filter((f) => f.concept === concept);
  if (isFact && existing === undefined) {
    return refuse(storeId, "rejected", "unknown-target", `The store has no fact ${target}.`);
  }
  if (!isFact && inConcept.length === 0 && note === undefined) {
    const inFolder = folder !== undefined && concept.startsWith(`${folder}/`);
    if (!inFolder || (await taken(concept))) {
      return refuse(storeId, "rejected", "unknown-target", `The store has no concept ${concept}.`);
    }
    if (noteTitle === undefined) return invalid("A new note needs a title.");
    note = { title: noteTitle };
  }
  const givenTags =
    request.tags !== undefined && request.tags.length > 0 ? request.tags : undefined;
  if (givenTags !== undefined && note === undefined) {
    return invalid("Tags go only with a new note.");
  }
  const tags = givenTags === undefined ? undefined : tagsOf(givenTags);
  if (typeof tags === "string") return invalid(tags);
  if (note !== undefined) {
    const unwritable = conceptPlaceProblem(concept, config.exclude);
    if (unwritable !== undefined)
      return invalid(`A note cannot be made at ${concept}: it ${unwritable}.`);
    // The title and tags are written into the note and the pull request, like the words.
    const leaks = [note.title, ...(tags ?? [])].some(
      (t) => checkTextPrivacy(t, "pr-body", { attribution: config.write.attribution }).length > 0,
    );
    if (leaks) return invalid("The note's title or tags hold text the store must not record.");
  }

  if (existing === undefined) {
    const title = sectionTitle(request, target);
    if (title === "" || title.length > 80 || /^[#>\-*|]/.test(title) || title.includes("\u0000")) {
      return invalid("The title must be a short plain line that does not start with markup.");
    }
    if (
      inConcept.some(
        (f) => ("section" in f.at ? f.at.section : "").toLowerCase() === title.toLowerCase(),
      )
    ) {
      return invalid(`The concept already has a section called "${title}"; give another --title.`);
    }
  }

  const sourceId = sourceIdFor(recipe, existing, inConcept);
  const built = factSkeleton(target, concept, request, recipe, existing, inConcept, sourceId);
  if (note !== undefined) built.fact.title = note.title;

  // 3. The source: permitted, and (unless attested) fetched by Silica.
  const now = ctx.clock.now();
  let mode: "derived" | "pinned" | "attested";
  let extractSpec: Extract | undefined;
  let pin: Fact["pin"];
  let rev: string | undefined;
  let attest: Fact["attest"];
  if (recipe.kind === "attested") {
    const days = config.teach?.expiresDays;
    const ends =
      request.attestExpires ??
      (days === undefined ? undefined : dayOf(now.getTime() + days * DAY_MS));
    const endsAt =
      ends !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(ends)
        ? Date.parse(`${ends}T00:00:00Z`)
        : Number.NaN;
    if (
      Number.isNaN(endsAt) ||
      dayOf(endsAt) !== ends ||
      endsAt <= now.getTime() ||
      endsAt > now.getTime() + MAX_ATTEST_DAYS * DAY_MS
    ) {
      return invalid(
        `An attested value needs attestExpires, a real date (YYYY-MM-DD) after today and within ${MAX_ATTEST_DAYS} days.`,
      );
    }
    mode = "attested";
    attest = {
      by: `human:${request.contributor}`,
      at: wholeSeconds(now),
      expires: `${ends}T00:00:00Z`,
      ...provenance,
    };
  } else {
    if (!isSourcePermitted(recipe, config.sources.allow, ctx.egress)) {
      return refuse(
        storeId,
        "refused",
        "source-not-allowed",
        "The source is not on the store's allowlist, so it was not fetched.",
      );
    }
    const fetched = await fetchSource(ctx, recipe, request.deadlineMs ?? ctx.deadlineMs);
    if (!fetched.ok) {
      return refuse(storeId, "rejected", "source-unreachable", sentence(fetched.detail));
    }
    const plan = planFact({
      fact: built.fact,
      ...(given ? { extract: given } : {}),
      text: fetched.fetched.text,
      rev: fetched.fetched.rev,
      now,
      extractOptions: { allowRegex: config.sources.allowRegexExtractor, parseYaml: ctx.parseYaml },
    });
    if (!plan.ok) {
      return refuse(
        storeId,
        "rejected",
        plan.reason,
        plan.detail,
        plan.missingTerms ? { missingTerms: plan.missingTerms } : {},
      );
    }
    mode = plan.mode;
    extractSpec = plan.extract;
    pin = plan.pin;
    rev = fetched.fetched.rev;
  }

  // 4. The change.
  const key = built.fact.key;
  const spec = {
    id: built.fact.id,
    at: built.fact.at,
    source: sourceId,
    mode,
    ...(extractSpec ? { extract: extractSpec } : {}),
    ...(pin ? { pin } : {}),
    ...(attest ? { attest } : {}),
  };
  if (
    existing !== undefined &&
    existing.state === "present" &&
    claimedText(existing.value ?? "") === claimedText(request.value) &&
    existing.mode === mode &&
    sameRecipe(existing.source, recipe) &&
    // Every attested recipe is the same, so an attestation is the same only if its person, its end
    // and its provenance are: a renewed or corrected attestation is a change.
    (attest === undefined ||
      (existing.attest !== undefined &&
        sameRecipe(attestWithoutTime(existing.attest), attestWithoutTime(attest))))
  ) {
    return {
      store: storeId,
      outcome: "no-change",
      detail: "The store already holds this value from this source.",
      key,
      mode,
    };
  }
  const change: ChangeSet = {
    store: storeId,
    concept,
    op: existing ? "update-fact" : note ? "create-concept" : "create-fact",
    fact: spec,
    value: request.value,
    ...(note
      ? { newConcept: { type: NOTE_TYPE, title: note.title, ...(tags ? { tags } : {}) } }
      : {}),
    source: {
      id: sourceId,
      // A source id the concept already uses keeps the name its `sources[]` entry gives it.
      resource:
        [existing, ...inConcept].find((f) => f?.sourceId === sourceId)?.sourceRef?.resource ??
        sourceResource(recipe),
      recipe,
    },
    stamp: {
      by: "process:silica",
      at: wholeSeconds(now),
      generated: existing === undefined,
      // Nothing was checked against a source when a person's word is recorded, so no `verified`.
      verified: recipe.kind !== "attested",
    },
    ...(request.gapId !== undefined ? { gapId: request.gapId } : {}),
    ...(config.write.log
      ? {
          log: {
            kind: existing ? ("Update" as const) : ("Creation" as const),
            text: `${existing ? "Corrected" : "Added"} ${key} from a submission.`,
          },
        }
      : {}),
  };

  // 5. Hand it to the writer; the gap is resolved once the change is proposed or merged.
  const repair: RepairDeps = {
    ...ctx.repair,
    store: storeId,
    clock: ctx.clock,
    adapter: ctx.okf,
    write: ctx.write,
    ...(ctx.credit && request.contributor !== undefined
      ? { contributor: request.contributor }
      : {}),
  };
  const deadline = { expiresAt: now.getTime() + (request.deadlineMs ?? ctx.deadlineMs) };
  const storeUpdate = await proposeSubmission(
    {
      key: key as FactKey,
      value: request.value,
      change,
      source: { resource: sourceResource(recipe), ...(rev ? { rev } : {}) },
      mode,
    },
    repair,
    deadline,
  );
  await ctx.count().catch(() => undefined);
  if (storeUpdate.failed) {
    return refuse(
      storeId,
      "rejected",
      "cannot-write",
      `${mode === "attested" ? "The person's word was not recorded" : "The value is supported by the source, but the store could not take the change"}: ${sentence(storeUpdate.detail ?? "unknown")}`,
      { key, mode },
    );
  }
  if (request.gapId !== undefined) {
    const done = storeUpdate.status === "pr-opened" || storeUpdate.status === "merged";
    const waiting = storeUpdate.status === "recipe" || storeUpdate.status === "queued";
    if (done || waiting)
      await ctx.gaps.set(request.gapId, done ? "resolved" : "in-progress").catch(() => undefined);
  }
  return {
    store: storeId,
    outcome: "accepted",
    detail:
      mode === "attested"
        ? `The value is recorded as a person's word${note !== undefined ? ", in a new note" : ""} (attested until ${attest?.expires.slice(0, 10)}); it was not checked against a source.`
        : `The value is supported by the source (${mode}).`,
    key,
    mode,
    level: mode === "derived" ? "re-derived" : mode === "pinned" ? "unchanged" : "attested",
    storeUpdate,
  };
}

/** The tags of a new note, checked (duplicates dropped), or why they cannot be taken. */
function tagsOf(given: readonly string[]): string[] | string {
  return noteTagsProblem(given) ?? [...new Set(given)];
}

/** The id of a new note in `folder`: the slug of its title, with a number when that is taken. */
async function freeNoteId(
  folder: string,
  title: string,
  taken: (id: string) => Promise<boolean>,
): Promise<string> {
  const base = `${folder}/${slugOf(title) || "note"}`;
  let id = base;
  // A reserved name (index, log) is never free: the number makes it an ordinary note.
  for (let n = 2; RESERVED_FILES.has(`${id.split("/").at(-1)}.md`) || (await taken(id)); n++) {
    id = `${base}-${n}`;
  }
  return id;
}

/**
 * The `ref` and `said` of an attested submission, checked, or why they cannot be taken. They are
 * written into the store and the pull request's change, so they pass the same privacy check as its
 * text; so does an attested value.
 */
function provenanceOf(
  request: SubmitRequest,
  recipe: SourceRecipe,
  attribution: Attribution,
): Pick<Attest, "ref" | "said"> | string {
  const attested = recipe.kind === "attested";
  const leaks = (text: string): boolean =>
    checkTextPrivacy(text, "pr-body", { attribution }).length > 0;
  // An attested value has no source text that could excuse an address in it, so it is checked
  // like the pull request's own text; a value read from a source is the source's business.
  if (attested && leaks(request.value)) {
    return "The value holds something the store must not record as a person's word (an address, or a label such as 'email:').";
  }
  if (request.ref === undefined && request.said === undefined) return {};
  if (!attested) {
    return "ref and said record where and how a person said something; they go only with an attested source.";
  }
  const out: Pick<Attest, "ref" | "said"> = {};
  if (request.ref !== undefined) {
    const ref = validateAttestRef(request.ref);
    if (!ref.ok) return `The ref ${ref.errors[0]?.message ?? "is not valid"}.`;
    out.ref = ref.value;
  }
  if (request.said !== undefined) {
    const said = validateAttestSaid(request.said);
    if (!said.ok) return `The said text ${said.errors[0]?.message ?? "is not valid"}.`;
    out.said = said.value;
  }
  for (const text of [out.ref, out.said]) {
    if (text !== undefined && leaks(text)) {
      return "The ref or the said text holds something the store must not record (an address, or a label such as 'email:').";
    }
  }
  return out;
}

/** The id the source goes under: the one an existing fact already uses for this recipe. */
export function sourceIdFor(
  recipe: SourceRecipe,
  existing: Fact | undefined,
  inConcept: Fact[],
): string {
  const same = [existing, ...inConcept].find(
    (f) => f?.sourceId !== undefined && sameRecipe(f.source, recipe),
  );
  if (same?.sourceId) return same.sourceId;
  const taken = new Set(inConcept.map((f) => f.sourceId));
  const wanted = slugOf(sourceResource(recipe)).slice(0, 30) || "source";
  return taken.has(wanted)
    ? `${wanted}-${sha256Hex(canonicalValue(recipe) ?? "").slice(0, 6)}`
    : wanted;
}

/** A fact without how it is checked: what `planFact` decides anew from a source. */
export type UncheckedFact = Omit<Fact, "mode" | "extract" | "pin" | "unpinned">;

/** The fact without its mode, extractor, pin and unpinned record. */
export function withoutChecks(fact: Fact): UncheckedFact {
  const { mode: _m, extract: _e, pin: _p, unpinned: _u, ...rest } = fact;
  return rest;
}

/** The fact a submission makes: an existing one corrected, or a new section of the concept. */
function factSkeleton(
  target: string,
  concept: string,
  request: SubmitRequest,
  recipe: SourceRecipe,
  existing: Fact | undefined,
  inConcept: Fact[],
  sourceId = "source",
): { fact: UncheckedFact } {
  if (existing) {
    return {
      fact: {
        ...withoutChecks(existing),
        state: "present",
        value: request.value,
        source: recipe,
        sourceId,
      },
    };
  }
  const title = sectionTitle(request, target);
  const taken = new Set(inConcept.map((f) => f.id));
  const base = slugOf(title) || "fact";
  let id = base;
  for (let n = 2; taken.has(id) || !FACT_ID_PATTERN.test(id); n++) id = `${base}-${n}`;
  return {
    fact: {
      key: `${concept}#${id}` as FactKey,
      concept,
      id,
      title: inConcept[0]?.title ?? concept,
      at: { section: title },
      state: "present",
      value: request.value,
      source: recipe,
      sourceId,
    },
  };
}

/** The name of the new section: one plain line, as the submitter titled it or the value begins. */
function sectionTitle(request: SubmitRequest, target: string): string {
  const first = request.value.split("\n").find((l) => l.trim() !== "") ?? target;
  const raw = request.title ?? first.replace(/^#+\s*/, "").slice(0, 60);
  return raw.replace(/\s+/g, " ").trim();
}
