// The enforcement that does not depend on the model remembering: facts put before it, the gate at
// the end of the turn, and the confirmation before a write. All through a real Pi session.

import { RESEARCH_DIRECTIVE } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { describeChange, diffLines } from "../src/diff.ts";
import { buildPrompt, parseFindings } from "../src/researcher.ts";
import { type Harness, start } from "./harness.ts";

const A = "services/service-a";
const ZEBRA = ["silica_lookup", { query: "zebra migration patterns" }] as [
  string,
  { query: string },
];

/** The hidden messages Silica added to the session, by kind. */
function added(h: Harness, customType: string): string[] {
  return h.session.messages.flatMap((m) =>
    m.role === "custom" && m.customType === customType
      ? [typeof m.content === "string" ? m.content : JSON.stringify(m.content)]
      : [],
  );
}

describe("the facts put before the model", () => {
  it("adds the store's facts, with their labels, to a prompt it covers", async () => {
    const h = await start([]);
    await h.session.prompt("What port does service-a use?");
    const [facts] = added(h, "silica-facts");
    expect(facts).toContain("[VERIFIED:");
    expect(facts).toContain(`${A}#port`);
    expect(h.modelCalls()).toBe(1);
  });

  it("says nothing about a prompt the store has no bearing on", async () => {
    const h = await start([]);
    await h.session.prompt("zebra quartz xylophone");
    expect(added(h, "silica-facts")).toEqual([]);
  });

  it("can be turned off in the settings", async () => {
    const h = await start([], { settings: { config: "<deployment>", hooks: false } });
    await h.session.prompt("What port does service-a use?");
    expect(added(h, "silica-facts")).toEqual([]);
  });

  it("never proposes a change to the store, even one that writes without asking and is stale", async () => {
    const h = await start([], { git: true, ui: "yes" });
    await h.session.prompt("service-a build command");
    expect(added(h, "silica-facts")[0]).toContain("[UNVERIFIED:");
    expect(h.pushed()).toBe("");
    expect(h.dialogs).toEqual([]);
  });
});

describe("what the facts hook leaves behind", () => {
  it("records no gap and no count for a prompt the store cannot answer", async () => {
    const h = await start([]);
    await h.session.prompt("zebra quartz xylophone");
    await h.session.prompt("/silica gaps");
    expect(h.notes.at(-1)).toBe("Silica: no open gaps.");
  });

  it("does not add the same facts twice while they are still in the model's context", async () => {
    const h = await start([]);
    await h.session.prompt("What port does service-a use?");
    await h.session.prompt("What port does service-a use?");
    expect(added(h, "silica-facts")).toHaveLength(1);
  });
});

describe("the gate at the end of the turn", () => {
  it("is off with the facts hook when the settings turn the hooks off", async () => {
    const h = await start([ZEBRA, "I do not know.", "Unused."], {
      settings: { config: "<deployment>", hooks: false },
    });
    await h.session.prompt("What do zebras migrate for?");
    expect(added(h, "silica-research")).toEqual([]);
    expect(h.modelCalls()).toBe(2);
  });

  it("is not satisfied by a submit that failed", async () => {
    const h = await start([ZEBRA, ["silica_submit", {}], "I do not know.", "Unverified."]);
    await h.session.prompt("What do zebras migrate for?");
    expect(h.results()[1]?.isError).toBe(true);
    expect(added(h, "silica-research")).toHaveLength(1);
  });

  it("sends the model back once when research was asked for and nothing was submitted", async () => {
    // The model looks up what the store lacks, then answers without researching, twice over.
    const h = await start([ZEBRA, "I do not know.", "Still no source."]);
    await h.session.prompt("What do zebras migrate for?");
    expect(added(h, "silica-research")).toEqual([expect.stringContaining(RESEARCH_DIRECTIVE)]);
    // The lookup, the answer, and the one extra request the gate asked for; never a second.
    expect(h.modelCalls()).toBe(3);
    // The second answer is the one the gate asked for.
    expect(h.session.getLastAssistantText()).toBe("Still no source.");
  });

  it("lets the turn end when a submit followed the lookup", async () => {
    const source = { kind: "file", path: "snapshots/service-a/README.markdown" };
    const h = await start([
      ZEBRA,
      ["silica_submit", { target: A, title: "Build copy", value: "npm run build", source }],
      "Submitted.",
    ]);
    await h.session.prompt("What do zebras migrate for?");
    expect(added(h, "silica-research")).toEqual([]);
    expect(h.modelCalls()).toBe(3);
  });

  it("lets the turn end when the lookup asked for nothing", async () => {
    const h = await start([["silica_lookup", { query: "port" }], "It is 8080."]);
    await h.session.prompt("What port does service-a use?");
    expect(added(h, "silica-research")).toEqual([]);
    expect(h.modelCalls()).toBe(2);
  });

  it("starts each turn afresh", async () => {
    const h = await start([ZEBRA, "No.", "Unverified.", "Fine."]);
    await h.session.prompt("What do zebras migrate for?");
    await h.session.prompt("Thanks.");
    expect(added(h, "silica-research")).toHaveLength(1);
  });
});

describe("the confirmation before a write", () => {
  const lookup = ["silica_lookup", { query: "service-a build command" }] as [
    string,
    { query: string },
  ];

  it("shows the change as a diff, and writes when the person agrees", async () => {
    const h = await start([lookup], { git: true, ui: "yes" });
    await h.session.prompt("What is the build command of service-a?");
    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]).toMatch(/branch: silica\//);
    expect(h.dialogs[0]).toMatch(/^- .*npm run build$/m);
    expect(h.dialogs[0]).toMatch(/^\+ .*npm run build:prod/m);
    await h.session.agent.waitForIdle();
    expect(h.pushed()).toContain("silica/");
  });

  it("writes nothing when the person declines", async () => {
    const h = await start([lookup], { git: true, ui: "no" });
    await h.session.prompt("What is the build command of service-a?");
    expect(h.dialogs).toHaveLength(1);
    expect(h.pushed()).toBe("");
  });

  it("writes nothing, and asks nobody, when Pi has no UI", async () => {
    const h = await start([lookup], { git: true, ui: "none" });
    await h.session.prompt("What is the build command of service-a?");
    expect(h.dialogs).toEqual([]);
    expect(h.pushed()).toBe("");
    const [r] = h.results();
    expect(JSON.parse(r?.text ?? "{}").facts[0].storeUpdate).toMatchObject({ status: "disabled" });
  });
});

describe("the change as shown", () => {
  it("keeps the changed middle with a little around it", () => {
    expect(diffLines("a\nb\nc\nd\ne\nf", "a\nb\nc\nX\ne\nf")).toEqual([
      "  b",
      "  c",
      "- d",
      "+ X",
      "  e",
      "  f",
    ]);
    expect(diffLines(null, "x\ny")).toEqual(["+ x", "+ y"]);
  });

  it("says so when it cannot show a change in full, and names what it left out", () => {
    const big = Array.from({ length: 400 }, (_, i) => `${"x".repeat(80)} ${i}`).join("\n");
    const text = describeChange({
      store: "main",
      branch: "silica/x",
      title: "Big",
      edits: [
        { path: "a.md", previous: null, next: big },
        { path: "b.md", previous: null, next: big },
        { path: "c.md", previous: "1", next: "2" },
      ],
    } as never);
    expect(text).toContain("NOT SHOWN IN FULL");
    expect(text).toMatch(/b\.md \(new file, not shown\)/);
    expect(text.length).toBeLessThan(9000);
  });

  it("names the store, the branch and each file", () => {
    const text = describeChange({
      store: "main",
      branch: "silica/fix",
      title: "Fix a value",
      edits: [{ path: "a.md", previous: "1", next: "2" }],
    } as never);
    expect(text).toContain("Fix a value");
    expect(text).toContain("Store: main, branch: silica/fix");
    expect(text).toContain("a.md (changed)");
    expect(text).toContain("- 1\n+ 2");
  });

  it("names the repository a proposal goes to", () => {
    const text = describeChange({
      store: "main",
      repo: "https://git.example.com/team/service",
      branch: "silica/upstream-x",
      title: "Record: Service",
      edits: [{ path: "README.md", previous: "1", next: "2" }],
    } as never);
    expect(text).toContain(
      "Repository: https://git.example.com/team/service, branch: silica/upstream-x (from the store main)",
    );
  });
});

describe("research with the host's model", () => {
  const brief = {
    store: "main",
    gapId: "g1",
    terms: ["zebra"],
    nearby: ["Service A"],
    allowedSources: [{ kind: "http", host: "docs.example" }],
    directive: "Investigate.",
    findingsSchema: { type: "array" },
  } as never;

  it("asks for findings in the shape Silica reads, and says what sources are allowed", () => {
    const prompt = buildPrompt(brief);
    expect(prompt).toContain("Question terms: zebra");
    expect(prompt).toContain("docs.example");
    expect(prompt).toContain('{"type":"array"}');
  });

  it("reads findings out of a reply with prose or a code fence around them", () => {
    const finding = { value: "v", source: { kind: "http", url: "https://docs.example/a" } };
    expect(parseFindings(`Here:\n\`\`\`json\n${JSON.stringify([finding])}\n\`\`\``)).toEqual([
      finding,
    ]);
    expect(parseFindings("nothing found")).toEqual([]);
    expect(parseFindings('[{"value": 3}]')).toEqual([]);
    expect(parseFindings("[not json]")).toEqual([]);
    // A bracket in the prose before the list, and a source that is not a recipe.
    expect(parseFindings(`See [1] for details: ${JSON.stringify([finding])}`)).toEqual([finding]);
    expect(parseFindings('[{"value": "v", "source": ["x"]}]')).toEqual([]);
  });
});
