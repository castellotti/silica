// Loads the extension into a real Pi session (Pi's SDK) whose model is a scripted fake, and has the
// model call each tool; what the model is given back is read from the session's own transcript.

import { describe, expect, it } from "vitest";
import { closers, start } from "./harness.ts";

const A = "services/service-a";

describe("the extension in a Pi session", () => {
  it("registers the tools", async () => {
    const { session } = await start([]);
    expect(session.getActiveToolNames()).toEqual(
      expect.arrayContaining([
        "silica_lookup",
        "silica_verify",
        "silica_submit",
        "silica_propose",
        "silica_promote",
        "silica_status",
      ]),
    );
  });

  it("silica_propose is refused where no repositories are listed, and checks the listing", async () => {
    const args = (repo: string) => ({
      fact: "services/service-b#retention",
      target: { repo, path: "README.md" },
      edit: { kind: "append-section", heading: "Retention", text: "30 days" },
    });
    const off = await start([["silica_propose", args("https://git.example.com/team-x/service-b")]]);
    await off.session.prompt("Propose it.");
    expect(JSON.parse(off.results()[0]?.text ?? "{}")).toMatchObject({
      outcome: "refused",
      reason: "not-configured",
    });
    const on = await start([["silica_propose", args("https://git.example.com/team-x/other")]], {
      deployment:
        "upstream:\n  repos:\n    - { repo: https://git.example.com/team-x/service-b, writer: gitlab }\n",
    });
    await on.session.prompt("Propose it.");
    expect(JSON.parse(on.results()[0]?.text ?? "{}")).toMatchObject({
      outcome: "refused",
      reason: "repo-not-listed",
    });
  });

  it("answers silica_lookup with verdicts", async () => {
    const h = await start([["silica_lookup", { query: "service-a port", limit: 3 }]]);
    await h.session.prompt("What port does service-a use?");
    const [lookup] = h.results();
    expect(lookup).toMatchObject({ tool: "silica_lookup", isError: false });
    const data = JSON.parse(lookup?.text ?? "{}");
    expect(data.facts[0]).toMatchObject({
      store: "main",
      key: `${A}#port`,
      verdict: { verified: true, level: "re-derived" },
    });
    expect(h.session.getLastAssistantText()).toBe("Done.");
  });

  it("answers several searches in one silica_lookup", async () => {
    const h = await start([
      ["silica_lookup", { queries: ["service-a port", "service-b rate limit"], limit: 4 }],
    ]);
    await h.session.prompt("What port does service-a use, and service-b's rate limit?");
    const [lookup] = h.results();
    expect(lookup).toMatchObject({ tool: "silica_lookup", isError: false });
    const data = JSON.parse(lookup?.text ?? "{}");
    expect(data.queries.map((q: { query: string }) => q.query)).toEqual([
      "service-a port",
      "service-b rate limit",
    ]);
  });

  it("confines silica_lookup to 'within'", async () => {
    const h = await start([
      ["silica_lookup", { query: "service port", limit: 20, within: ["services/service-a/"] }],
    ]);
    await h.session.prompt("What port does service-a use?");
    const [lookup] = h.results();
    expect(lookup).toMatchObject({ tool: "silica_lookup", isError: false });
    const keys = (JSON.parse(lookup?.text ?? "{}").facts as Array<{ key: string }>).map(
      (f) => f.key,
    );
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith(`${A}#`))).toBe(true);
  });

  it("answers silica_verify for keys and for a value with its source", async () => {
    const h = await start([
      ["silica_verify", { keys: [`${A}#port`] }],
      [
        "silica_verify",
        {
          fact: {
            value: "npm run build",
            source: { kind: "file", path: "snapshots/service-a/README.markdown" },
          },
        },
      ],
    ]);
    await h.session.prompt("Check these.");
    const [keys, claim] = h.results().map((r) => JSON.parse(r.text));
    expect(keys).toMatchObject({ kind: "keys", ok: true });
    expect(claim).toMatchObject({ kind: "claim", ok: true });
  });

  it("silica_verify refuses both or neither of keys and fact, as a failed tool call", async () => {
    const h = await start([["silica_verify", {}]]);
    await h.session.prompt("Check nothing.");
    const [r] = h.results();
    expect(r?.isError).toBe(true);
    expect(r?.text).toMatch(/exactly one of 'keys' or 'fact'/);
  });

  it("silica_submit proposes a supported value and rejects an unsupported one", async () => {
    const source = { kind: "file", path: "snapshots/service-a/README.markdown" };
    const h = await start(
      [
        [
          "silica_submit",
          { target: A, title: "Build command copy", value: "npm run build", source },
        ],
        [
          "silica_submit",
          { target: A, title: "Wrong", value: "The server listens on port 9999.", source },
        ],
      ],
      { mode: "recipe" },
    );
    await h.session.prompt("Submit these.");
    const [ok, bad] = h.results().map((r) => JSON.parse(r.text));
    expect(ok).toMatchObject({
      outcome: "accepted",
      mode: "derived",
      storeUpdate: { status: "recipe" },
    });
    expect(bad).toMatchObject({ outcome: "rejected", reason: "not-in-source" });
  });

  it("silica_submit records a person's word as theirs only when the settings name them", async () => {
    const taught = [
      "silica_submit",
      {
        target: `${A}#port`,
        value: "service-a listens on port 9090.",
        source: { kind: "attested" },
        attestExpires: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
      },
    ] as [
      string,
      { target: string; value: string; source: { kind: string }; attestExpires: string },
    ];
    const nobody = await start([taught], { mode: "recipe", teach: true });
    await nobody.session.prompt("Remember this.");
    expect(JSON.parse(nobody.results()[0]?.text ?? "{}")).toMatchObject({
      outcome: "refused",
      reason: "attested-not-permitted",
    });
    for (const close of closers.splice(0).reverse()) await close();
    const named = await start([taught], {
      mode: "recipe",
      teach: true,
      settings: { config: "<deployment>", as: "alex" },
    });
    await named.session.prompt("Remember this.");
    const r = JSON.parse(named.results()[0]?.text ?? "{}");
    expect(r).toMatchObject({ outcome: "accepted", mode: "attested" });
    expect(JSON.stringify(r.storeUpdate)).toContain("human:alex");
  });

  it("answers silica_status", async () => {
    const h = await start([["silica_status", {}]]);
    await h.session.prompt("Status?");
    const [status] = h.results();
    expect(status?.isError).toBe(false);
    expect(JSON.parse(status?.text ?? "{}").stores).toEqual([
      expect.objectContaining({ id: "main", state: "available" }),
    ]);
  });

  it("cuts a long answer to maxOutput and says so", async () => {
    const h = await start([["silica_lookup", { query: "service", limit: 25 }]], {
      settings: { config: "<deployment>", maxOutput: 2000 },
    });
    await h.session.prompt("Everything about services.");
    const [r] = h.results();
    expect((r?.text ?? "").length).toBeLessThanOrEqual(2000);
    expect(JSON.parse(r?.text ?? "{}").truncated?.note).toMatch(/too long/);
  });

  it("shows the stores with /silica, and the questions it could not answer with /silica gaps", async () => {
    const h = await start([["silica_lookup", { query: "zebra migration patterns" }]]);
    await h.session.prompt("/silica");
    expect(h.notes[0]).toMatch(/1 store\(s\)\n {2}main: available/);
    await h.session.prompt("Is there anything about zebras?");
    await h.session.prompt("/silica gaps");
    // Only the model's own lookup opened one: the lookup of the prompt records nothing.
    expect(h.notes.at(-1)).toMatch(/1 open gap\(s\)\n.*main: migration pattern zebra/);
    await h.session.prompt("/silica bogus");
    expect(h.notes.at(-1)).toBe("Usage: /silica [status|gaps]");
  });

  it("reads the project's settings only when the project is trusted", async () => {
    const ask = ["silica_lookup", { query: "service", limit: 25 }] as [
      string,
      Record<string, string | number>,
    ];
    const project = { maxOutput: 2000 };
    const untrusted = await start([ask], { project, trusted: false });
    await untrusted.session.prompt("Everything about services.");
    expect(JSON.parse(untrusted.results()[0]?.text ?? "{}").truncated).toBeUndefined();
    for (const close of closers.splice(0).reverse()) await close();
    const trusted = await start([ask], { project, trusted: true });
    await trusted.session.prompt("Everything about services.");
    expect(JSON.parse(trusted.results()[0]?.text ?? "{}").truncated?.note).toMatch(/too long/);
  });

  it("fails a call, saying why, when a settings file is not usable", async () => {
    const h = await start([["silica_status", {}]], { project: { maxOutput: 10 }, trusted: true });
    await h.session.prompt("Status?");
    const [r] = h.results();
    expect(r?.isError).toBe(true);
    expect(r?.text).toMatch(/settings are not usable.*maxOutput/);
  });

  it("looks for the project's own deployment file only when the project is trusted", async () => {
    const ask = ["silica_status", {}] as [string, Record<string, string>];
    const untrusted = await start([ask], { settings: {}, trusted: false });
    await untrusted.session.prompt("Status?");
    expect(untrusted.results()[0]?.isError).toBe(true);
    for (const close of closers.splice(0).reverse()) await close();
    const trusted = await start([ask], { settings: {}, trusted: true });
    await trusted.session.prompt("Status?");
    expect(trusted.results()[0]?.isError).toBe(false);
  });
});
