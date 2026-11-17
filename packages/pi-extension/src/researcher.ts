// Research with the model the person is already using in Pi: it is asked, once, for findings in the
// shape Silica reads, and Silica checks every one against its own fetch of the source before
// anything is written. The model is given no tools here and no way to write; what it names is a
// claim, not a fact.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Finding, ResearchBrief, Researcher } from "@silica/core";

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

/** The first JSON array in a reply, which may be wrapped in a code fence or sentences. */
export function parseFindings(text: string): Finding[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (f): f is Finding =>
      typeof f === "object" &&
      f !== null &&
      typeof (f as Finding).value === "string" &&
      typeof (f as Finding).source === "object" &&
      (f as Finding).source !== null,
  );
}

/** A researcher that asks the host's current model. */
export function hostModelResearcher(current: ContextSource): Researcher {
  return {
    async research(brief, deadline) {
      const ctx = current();
      const model = ctx?.model;
      if (ctx === undefined || model === undefined) return [];
      const wait = Math.max(0, deadline.expiresAt - Date.now());
      const abort = AbortSignal.timeout(wait);
      const reply = await ctx.modelRegistry
        .streamSimple(
          model,
          {
            messages: [{ role: "user", content: buildPrompt(brief), timestamp: Date.now() }],
          },
          { signal: abort },
        )
        .result();
      const text = reply.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return parseFindings(text);
    },
  };
}
