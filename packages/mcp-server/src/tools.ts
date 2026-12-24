// What each tool is called and how it is described to a model. The MCP server and the Pi extension
// give the same tools to different hosts; the words are kept in one place so they stay alike.

export interface ToolText {
  title: string;
  description: string;
}

export const TOOL_TEXT = {
  silica_lookup: {
    title: "Look up a fact in the knowledge store",
    description:
      "Call this BEFORE answering from memory when a question may be covered by the knowledge " +
      "store (facts about the services, systems, limits, commands and settings it documents). " +
      "Silica searches the store and checks each fact it finds against its source before " +
      "answering, so every fact carries a verdict: 'verified' means it was just checked, other " +
      "levels say what could not be. A fact whose source has changed is answered with the " +
      "current value. For one question with several phrasings or key terms, give them all as " +
      "'queries' in one call rather than one call each. 'within' confines the lookup to some " +
      "folders of the store. 'coverage' says whether the store covers the question; when it " +
      "does not, say so rather than guessing, and follow 'research' if it is given.",
  },
  silica_verify: {
    title: "Check facts, or a value, against their sources",
    description:
      "Call this to re-check facts of the store against their sources right now (give 'keys', " +
      "the fact keys from a lookup, with 'store' set to the store each fact is labelled with), " +
      "or to check a value you have found elsewhere against the source it names (give 'fact': " +
      "value and source) before relying on it or submitting it. Nothing is stored or changed. " +
      "Give exactly one of 'keys' or 'fact'.",
  },
  silica_submit: {
    title: "Offer a value and its source to the knowledge store",
    description:
      "Call this when you have found a value the store lacks or has wrong, together with the " +
      "source it came from (a URL, a file in the store, or a git file on the store's " +
      "allowlist). Silica fetches the source itself and checks that it supports the value; a " +
      "supported value is proposed to the store as a change for review, anything else is " +
      "rejected with what is missing. Never include the source's text: only where it is. " +
      "Set 'store' to the store the fact is labelled with. 'target' is the fact key to " +
      "correct, or the concept id to add a fact to; a lookup's 'research' directive gives a " +
      "gapId instead. To record what a person told you, where the store allows it: show them " +
      "the wording and submit only once they have confirmed it, with source {kind: 'attested'}, " +
      "'ref' for where they said it and 'said' for their own words; give 'title' and no " +
      "'target' to start a new note. It is kept as their word until it expires, never as " +
      "checked.",
  },
  silica_propose: {
    title: "Propose a person's attested fact to the source it is about",
    description:
      "Call this after a person's word has been recorded (an attested fact) when the thing it is " +
      "about has its own documentation in a repository this deployment lists (silica_status says " +
      "whether any are): propose an edit of one markdown section of a file there, so the fact can " +
      "later be checked against that file instead of resting on their word. Write the section's " +
      "text yourself, show it to the person and call this only once they have confirmed it. " +
      "Silica reads the file, applies the edit and proposes it for review only if the section " +
      "holds the fact's value; otherwise it is refused with what is missing.",
  },
  silica_promote: {
    title: "Check a person's attested fact against its source from now on",
    description:
      "Call this when a fact rests on a person's word (an attested fact) and its source now " +
      "holds the same value, typically once a change made with silica_propose has been merged. " +
      "Silica reads the source itself (by default the file and section it proposed) and, only " +
      "if the value is there, proposes the store change that checks the fact against it and " +
      "drops the attestation. A source the store does not allow is refused with the rule that " +
      "would allow it, for a person to add; Silica never changes an allowlist.",
  },
  silica_status: {
    title: "Show what this Silica service holds",
    description:
      "Call this to see which stores are available, whether each is healthy, whether Silica " +
      "may write changes to it, and how many questions the store could not answer. Takes no " +
      "arguments.",
  },
} as const satisfies Record<string, ToolText>;

/** What a client is told once, when it connects. Clients may drop it, so each tool says it too. */
export const INSTRUCTIONS =
  "Silica checks what a knowledge store says against its sources. Call silica_lookup before " +
  "answering from memory about a fact the store may hold: each fact comes with a verdict saying " +
  "whether it was just checked against its source. Prefer verified facts, state the level of " +
  "anything else, and say when the store does not cover a question. Use silica_submit to offer a " +
  "value together with the source it came from; it is checked, never trusted.";
