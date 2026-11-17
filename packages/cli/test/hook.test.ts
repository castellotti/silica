// The hook command, fed the JSON Claude Code sends on each event.

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RESEARCH_DIRECTIVE } from "@castellotti/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git } from "../../runtime/test/repos.ts";
import { EXIT, main } from "../src/index.ts";
import { fixtureCopy } from "./helpers.ts";

let root: string;
let store: string;

beforeEach(async () => {
  ({ root, store } = await fixtureCopy("silica-hook-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SESSION = "6f1c9a52-1d47-4a3e-9b57-0d1f2e3a4b5c";

interface Run {
  code: number;
  out: string;
  err: string;
}

/** Runs `silica hook <event>` with `input` (JSON, or raw text) on stdin. */
async function hook(
  event: string,
  input: unknown,
  env: NodeJS.ProcessEnv = { SILICA_STORE_PATH: store },
  cwd = root,
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await main(["hook", event], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    env: { SILICA_STATE_DIR: join(root, "state"), SILICA_HOME: join(root, "none"), ...env },
    cwd,
    stdin: async () => (typeof input === "string" ? input : JSON.stringify(input)),
  });
  return { code, out, err };
}

const prompt = (text: string, extra: object = {}) => ({
  session_id: SESSION,
  transcript_path: "/tmp/transcript.jsonl",
  cwd: root,
  permission_mode: "default",
  hook_event_name: "UserPromptSubmit",
  prompt: text,
  ...extra,
});

const tool = (name: string, response: unknown) => ({
  session_id: SESSION,
  cwd: root,
  hook_event_name: "PostToolUse",
  tool_name: name,
  tool_input: { query: "billing owner" },
  tool_response: response,
  tool_use_id: "toolu_01ABC",
});

const stopInput = (extra: object = {}) => ({
  session_id: SESSION,
  cwd: root,
  hook_event_name: "Stop",
  stop_hook_active: false,
  last_assistant_message: "The owner is the platform team.",
  ...extra,
});

/** What the lookup tool returns to the client when it asks for research. */
const NEEDS_RESEARCH = {
  content: [{ type: "text", text: `Research needed (gap-1): ${RESEARCH_DIRECTIVE}\n` }],
  structuredContent: {
    research: [
      { store: "main", gapId: "gap-1", directive: RESEARCH_DIRECTIVE, submitTool: "silica_submit" },
    ],
  },
};
const ANSWERED = {
  content: [{ type: "text", text: "1 fact, coverage covered.\n" }],
  structuredContent: { facts: [{ key: "services/service-a#port" }] },
};

const LOOKUP = "mcp__plugin_silica_silica__silica_lookup";
const SUBMIT = "mcp__plugin_silica_silica__silica_submit";

async function counters(): Promise<Record<string, number>> {
  return JSON.parse(await readFile(join(root, "state", "hooks", "counters.json"), "utf8"));
}

describe("silica hook user-prompt-submit", () => {
  it("gives the model the labelled facts a prompt matches", async () => {
    const r = await hook("user-prompt-submit", prompt("What port does service-a listen on?"));
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toBe("");
    const out = JSON.parse(r.out);
    expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain(
      "[VERIFIED: re-derived] service-a (services/service-a#port)",
    );
    expect(await counters()).toMatchObject({ promptLookups: 1, promptInjected: 1 });
  });

  it("includes the research directive for a question the store cannot answer", async () => {
    const r = await hook("user-prompt-submit", prompt("Who is the billing owner?"));
    const { additionalContext } = JSON.parse(r.out).hookSpecificOutput;
    expect(additionalContext).toContain("[UNVERIFIED: not in the store]");
    expect(additionalContext).toContain(RESEARCH_DIRECTIVE);
  });

  it("says nothing about a prompt the store has no bearing on", async () => {
    const r = await hook("user-prompt-submit", prompt("zebra quartz xylophone"));
    expect(r).toEqual({ code: EXIT.ok, out: "", err: "" });
    expect(await counters()).toMatchObject({ promptLookups: 1, promptInjected: 0 });
  });

  it("leaves slash commands and empty prompts alone", async () => {
    for (const text of ["/clear service-a port", "  "]) {
      expect(await hook("user-prompt-submit", prompt(text))).toEqual({
        code: EXIT.ok,
        out: "",
        err: "",
      });
    }
  });

  it("never writes to the store, whatever its settings say", async () => {
    // A git store that writes without asking, and a fact whose source has changed.
    const config = join(store, ".silica", "config.yaml");
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace("mode: disabled", "mode: local"),
    );
    await writeFile(
      join(store, "snapshots", "service-a", "README.markdown"),
      (await readFile(join(store, "snapshots", "service-a", "README.markdown"), "utf8")).replace(
        "npm run build\n",
        "npm run build:prod\n",
      ),
    );
    git(store, "init", "-q");
    git(store, "add", "-A");
    git(store, "commit", "-q", "-m", "base");
    const remote = join(root, "remote.git");
    git(store, "clone", "-q", "--bare", store, remote);
    git(store, "remote", "add", "origin", remote);
    git(store, "fetch", "-q", "origin");
    const pushed = () => git(remote, "branch", "--list", "silica/*");

    const r = await hook("user-prompt-submit", prompt("service-a build command"));
    expect(r.out).toContain("[UNVERIFIED:");
    expect(pushed()).toBe("");
    expect(r.out).not.toContain("queued");

    // The same lookup by the CLI does repair the store, so the check above can fail.
    let out = "";
    await main(["lookup", "service-a", "build", "command"], {
      stdout: (t) => {
        out += t;
      },
      stderr: () => {},
      env: { SILICA_STORE_PATH: store, SILICA_STATE_DIR: join(root, "state2") },
      cwd: root,
    });
    expect(out).toContain("Store update: queued");
    expect(pushed()).toContain("silica/");
  });

  it("starts the turn afresh", async () => {
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    await hook("user-prompt-submit", prompt("zebra quartz xylophone"));
    expect((await hook("stop", stopInput())).out).toBe("");
  });
});

describe("silica hook post-tool-use and stop", () => {
  it("sends the model back once when research was needed and nothing was submitted", async () => {
    expect((await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH))).out).toBe("");
    const first = await hook("stop", stopInput());
    expect(JSON.parse(first.out)).toEqual({
      decision: "block",
      reason: expect.stringContaining(RESEARCH_DIRECTIVE),
    });
    expect(await counters()).toMatchObject({ researchNeeded: 1, stopBlocks: 1 });
    // Once only: the next stop of the turn goes through, flagged or not.
    expect((await hook("stop", stopInput())).out).toBe("");
    expect((await hook("stop", stopInput({ stop_hook_active: true }))).out).toBe("");
    expect((await counters()).stopBlocks).toBe(1);
  });

  it("does not block when Claude Code says a stop hook already continued the turn", async () => {
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    expect((await hook("stop", stopInput({ stop_hook_active: true }))).out).toBe("");
    // The guard did not use up the one block.
    expect(JSON.parse((await hook("stop", stopInput())).out).decision).toBe("block");
  });

  it("does not block when the lookup was answered", async () => {
    await hook("post-tool-use", tool(LOOKUP, ANSWERED));
    expect((await hook("stop", stopInput())).out).toBe("");
  });

  it("does not block after a submit", async () => {
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    await hook("post-tool-use", tool(SUBMIT, { structuredContent: { outcome: "rejected" } }));
    expect((await hook("stop", stopInput())).out).toBe("");
    expect(await counters()).toMatchObject({ researchNeeded: 1, submitsAfterDirective: 1 });
  });

  it("asks again when a later lookup needs research after an earlier submit", async () => {
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    await hook("post-tool-use", tool(SUBMIT, {}));
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    expect(JSON.parse((await hook("stop", stopInput())).out).decision).toBe("block");
  });

  it("sees a directive in the text of the result as well as in its data", async () => {
    await hook("post-tool-use", tool(LOOKUP, `Research needed (gap-1): ${RESEARCH_DIRECTIVE}`));
    expect(JSON.parse((await hook("stop", stopInput())).out).decision).toBe("block");
  });

  it("ignores other tools, and keeps each session's turn to itself", async () => {
    await hook("post-tool-use", tool("Bash", NEEDS_RESEARCH));
    await hook("post-tool-use", tool("mcp__plugin_silica_silica__silica_status", NEEDS_RESEARCH));
    expect((await hook("stop", stopInput())).out).toBe("");
    await hook("post-tool-use", tool(LOOKUP, NEEDS_RESEARCH));
    expect((await hook("stop", stopInput({ session_id: "another" }))).out).toBe("");
    expect(JSON.parse((await hook("stop", stopInput())).out).decision).toBe("block");
  });

  it("keeps a session id from naming a file outside the hooks directory", async () => {
    await hook("post-tool-use", { ...tool(LOOKUP, NEEDS_RESEARCH), session_id: "../../escape" });
    const files = await readdir(join(root, "state", "hooks"));
    expect(files.filter((f) => f.startsWith("turn-"))).toEqual(["turn-______escape.json"]);
    expect(await readdir(root)).not.toContain("escape.json");
  });
});

describe("a hook that cannot do its work", () => {
  it("exits quietly when no store is configured", async () => {
    const empty = join(root, "empty");
    await mkdir(empty);
    const env = { SILICA_STATE_DIR: join(root, "state"), SILICA_HOME: join(root, "none") };
    const quiet = { code: EXIT.ok, out: "", err: "" };
    expect(await hook("user-prompt-submit", prompt("service-a port"), env, empty)).toEqual(quiet);
    expect(await hook("stop", stopInput(), env, empty)).toEqual(quiet);
  });

  it("exits quietly on input that is not an event, with the reason only when asked", async () => {
    for (const input of [
      "",
      "not json",
      "[]",
      "{}",
      JSON.stringify({ prompt: "service-a port" }),
    ]) {
      expect(await hook("user-prompt-submit", input)).toEqual({ code: EXIT.ok, out: "", err: "" });
    }
    const loud = await hook("user-prompt-submit", "not json", {
      SILICA_STORE_PATH: store,
      SILICA_HOOK_DEBUG: "1",
    });
    expect(loud).toMatchObject({ code: EXIT.ok, out: "" });
    expect(loud.err).toMatch(/^silica hook: /);
  });

  it("takes the plugin's settings from the environment Claude Code gives its hooks", async () => {
    const r = await hook("user-prompt-submit", prompt("service-a port"), {
      CLAUDE_PLUGIN_OPTION_STORE_PATH: store,
      CLAUDE_PLUGIN_DATA: join(root, "data"),
      SILICA_STATE_DIR: "",
    });
    expect(r.out).toContain("[VERIFIED: re-derived]");
    await readdir(join(root, "data", "state", "hooks"));
  });

  it("refuses an event it does not know", async () => {
    const r = await hook("session-start", prompt("x"));
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("Usage: silica hook");
  });
});
