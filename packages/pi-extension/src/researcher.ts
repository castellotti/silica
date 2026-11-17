// Research with the model the person is already using in Pi: it is asked, once, for findings in the
// shape Silica reads, and Silica checks every one against its own fetch of the source before
// anything is written. The model is given no tools here and no way to write; what it names is a
// claim, not a fact.

import type { Finding, ResearchBrief, Researcher } from "@castellotti/core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The context of the call in progress, or undefined when there is none (nothing then researches). */
export type ContextSource = () => ExtensionContext | undefined;

export function buildPrompt(brief: ResearchBrief): string {
  const hosts = brief.allowedSources.map((rule) => JSON.stringify(rule)).join("\n");
  return [
    "You are helping a knowledge store fill a gap. Answer from sources you know are primary (the",
    "owning repository, the official documentation). If you do not know a source, return an empty list.",
    "",
    `Question terms: ${brief.terms.join(" ")}`,
    ...(brief.concept ? [`Concept: ${brief.concept}`] : []),
    ...(brief.key ? [`Fact: ${brief.key}`] : []),
    ...(brief.nearby.length > 0 ? [`Nearby concepts: ${brief.nearby.join(", ")}`] : []),
    "",
    "Sources the store allows (Silica fetches these itself; give no others):",
    hosts || "(none)",
    "",
    brief.directive,
    "",
    "Reply with only JSON, no prose: a list of findings matching this schema.",
    JSON.stringify(brief.findingsSchema),
  ].join("\n");
}

const isFinding = (f: unknown): f is Finding =>
  typeof f === "object" &&
  f !== null &&
  typeof (f as Finding).value === "string" &&
  typeof (f as Finding).source === "object" &&
  (f as Finding).source !== null &&
  !Array.isArray((f as Finding).source);

/**
 * The findings in a reply: the first JSON array in it that holds any, wherever prose, a footnote
 * such as "[1]" or a code fence puts it.
 */
export function parseFindings(text: string): Finding[] {
  const ends = [...text.matchAll(/\]/g)].map((m) => m.index as number).reverse();
  for (const start of [...text.matchAll(/\[/g)].map((m) => m.index as number)) {
    for (const end of ends) {
      if (end < start) break;
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        const found = Array.isArray(parsed) ? parsed.filter(isFinding) : [];
        if (found.length > 0) return found;
      } catch {
        // Not this span.
      }
    }
  }
  return [];
}

/** A researcher that asks the host's current model. */
export function hostModelResearcher(current: ContextSource): Researcher {
  return {
    async research(brief, deadline) {
      const ctx = current();
      const model = ctx?.model;
      if (ctx === undefined || model === undefined) return [];
      const wait = Math.max(0, deadline.expiresAt - Date.now());
      // The deadline, and the person's own abort of the turn.
      const abort = AbortSignal.any([
        AbortSignal.timeout(wait),
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      const reply = await ctx.modelRegistry
        .streamSimple(
          model,
          {
            messages: [{ role: "user", content: buildPrompt(brief), timestamp: Date.now() }],
          },
          { signal: abort },
        )
        .result();
      // A model that could not answer is a failed research, not "no source known".
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        throw new Error(reply.errorMessage ?? `the model call ended: ${reply.stopReason}`);
      }
      const text = reply.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return parseFindings(text);
    },
  };
}
