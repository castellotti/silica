import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Finding, type Researcher, validateStoreConfig } from "@castellotti/core";
import { parseYaml } from "@castellotti/store-okf";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, main } from "../src/index.ts";
import { fixtureCopy, replace } from "./helpers.ts";

let root: string;
let store: string;

beforeEach(async () => {
  ({ root, store } = await fixtureCopy("silica-cli-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

/** Runs the command in-process with a clean environment and the state under the test root. */
async function run(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; researcher?: Researcher } = {},
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await main(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    env: options.env ?? {
      SILICA_STATE_DIR: join(root, "state"),
      SILICA_HOME: join(root, "no-registry"),
    },
    cwd: options.cwd ?? store,
    ...(options.researcher ? { researcher: options.researcher } : {}),
  });
  return { code, out, err };
}

describe("usage", () => {
  it("prints help, and rejects unknown commands, flags and bad numbers with exit code 2", async () => {
    expect((await run(["--help"])).out).toContain("Usage: silica <command>");
    expect((await run(["lookup", "--help"])).code).toBe(EXIT.ok);
    const none = await run([]);
    expect([none.code, none.err]).toEqual([EXIT.error, expect.stringContaining("Usage:")]);
    for (const args of [
      ["frobnicate"],
      ["lookup", "x", "--bogus"],
      ["lookup"],
      ["lookup", "x", "--limit", "0"],
      ["lookup", "x", "--limit", "2x"],
      ["verify"],
      ["verify", "a#b", "--all"],
      ["verify", "--all", "--deadline", "-5"],
      ["gaps"],
      ["gaps", "list", "--status", "closed"],
      ["init"],
      ["check-store", "a", "b"],
      ["check-store", ".", "--store", "main"],
      ["status", "extra"],
      ["init", "x", "--store", "main"],
      ["init", "x", "--config", "c.yaml"],
      ["check-store", ".", "--config", "c.yaml"],
    ]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(EXIT.error);
      expect(result.err, args.join(" ")).toContain("silica --help");
    }
  });

  it("teach needs one statement, the person, and where it goes", async () => {
    const statement = "The build server is in the second rack.";
    for (const [args, message] of [
      [["teach", statement, "--title", "Build server"], "--as names who said it."],
      [["teach", statement, "--as", "alex"], "Give --about for a concept or fact, or --title"],
      [["teach", "--as", "alex", "--title", "x"], 'Usage: silica teach "<statement>"'],
      [["teach", "a", "b", "--as", "alex", "--title", "x"], 'Usage: silica teach "<statement>"'],
    ] as const) {
      const result = await run([...args]);
      expect([result.code, result.err], args.join(" ")).toEqual([
        EXIT.error,
        expect.stringContaining(message),
      ]);
    }
  });

  it("propose needs the fact, the file, one kind of edit and its text", async () => {
    const file = ["--repo", "https://git.example.com/team-x/service-b", "--path", "README.md"];
    for (const [args, message] of [
      [["propose", "--append", "A", "--text", "x", ...file], "Usage: silica propose <fact-key>"],
      [["propose", "a#b", "--append", "A", "--text", "x"], "--repo and --path name the file."],
      [["propose", "a#b", ...file, "--text", "x"], "Give one of --append or --replace."],
      [
        ["propose", "a#b", ...file, "--append", "A", "--replace", "B", "--text", "x"],
        "Give one of --append",
      ],
      [["propose", "a#b", ...file, "--append", "A"], "Give one of --text or --text-file."],
      [["propose", "a#b", ...file, "--append", "A", "--text", "x", "--level", "0"], "--level"],
    ] as const) {
      const result = await run([...args]);
      expect([result.code, result.err], args.join(" ")).toEqual([
        EXIT.error,
        expect.stringContaining(message),
      ]);
    }
  });

  it("prints the version", async () => {
    expect(await run(["--version"])).toMatchObject({ code: EXIT.ok, out: "development\n" });
  });
});

describe("init", () => {
  it("creates a store that passes check-store and refuses to run twice", async () => {
    const dir = join(root, "new store");
    const created = await run(["init", "new store"], { cwd: root });
    expect(created.code).toBe(EXIT.ok);
    expect((await readdir(dir)).sort()).toEqual([".silica", "index.md"]);
    const check = await run(["check-store", dir, "--json"]);
    expect(check.code).toBe(EXIT.ok);
    expect(JSON.parse(check.out)).toMatchObject({ errors: [], warnings: [] });

    const again = await run(["init", dir]);
    expect(again.code).toBe(EXIT.error);
    expect(again.err).toContain("already a Silica store");
  });

  it("keeps an existing index.md", async () => {
    const dir = join(root, "kept");
    await mkdir(dir);
    await writeFile(join(dir, "index.md"), "# Mine\n");
    const result = await run(["init", dir, "--json"]);
    expect(JSON.parse(result.out)).toMatchObject({
      created: [".silica/config.yaml"],
      kept: ["index.md"],
    });
    expect(await readFile(join(dir, "index.md"), "utf8")).toBe("# Mine\n");
  });

  it("writes any title as a plain YAML string", async () => {
    const dir = join(root, "t");
    const title = 'x"\n# y: [z]\\ {a: b}';
    expect((await run(["init", dir, "--title", title])).code).toBe(EXIT.ok);
    const parsed = parseYaml(await readFile(join(dir, ".silica", "config.yaml"), "utf8"));
    expect(parsed.ok).toBe(true);
    const config = validateStoreConfig(parsed.ok ? parsed.value : undefined);
    expect(config.ok && config.value.title).toBe('x" # y: [z]\\ {a: b}');
    expect(config.ok && config.value.sources.allow).toEqual([]);
  });
});

describe("init title", () => {
  it("refuses an empty title, which would make a store that fails check-store", async () => {
    for (const title of ["", "  \n "]) {
      const result = await run(["init", join(root, "e"), "--title", title]);
      expect([result.code, result.err]).toEqual([
        EXIT.error,
        expect.stringContaining("title must not be empty"),
      ]);
    }
    await expect(readdir(join(root, "e"))).rejects.toThrow();
  });
});

describe("check-store", () => {
  it("exits 2, not 1, for a directory that does not exist or is a file", async () => {
    await writeFile(join(root, "file"), "x");
    for (const dir of [join(root, "missing"), join(root, "file")]) {
      const result = await run(["check-store", dir]);
      expect([result.code, result.err]).toEqual([
        EXIT.error,
        expect.stringContaining("is not a directory"),
      ]);
    }
  });

  it("status --store shows only that store and rejects an unknown id", async () => {
    expect(
      JSON.parse((await run(["status", "--json", "--store", "main"])).out).stores,
    ).toHaveLength(1);
    const result = await run(["status", "--store", "other"]);
    expect([result.code, result.err]).toEqual([EXIT.error, "silica: Unknown store: other.\n"]);
  });

  it("reports warnings with exit code 0 and errors with exit code 1", async () => {
    const ok = await run(["check-store"]);
    expect(ok.code).toBe(EXIT.ok);
    expect(ok.out).toContain("0 errors, 2 warnings");
    expect(ok.out).toContain("warning  guides/onboarding.md sources[0].resource:");

    await writeFile(join(store, "services", "index.md"), "---\ntitle: x\n---\n");
    const bad = await run(["check-store", store]);
    expect(bad.code).toBe(EXIT.failed);
    expect(bad.out).toMatch(/^error {2}services\/index\.md: .*\[okf-index\]$/m);
  });
});

describe("lookup", () => {
  it("prints the labelled summary, or the result as JSON", async () => {
    const text = await run(["lookup", "service-a", "port", "--limit", "1"]);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).toContain("[VERIFIED: re-derived] service-a (services/service-a#port)");
    const json = JSON.parse(
      (await run(["lookup", "service-a port", "--limit", "1", "--json"])).out,
    );
    expect(json).toMatchObject({ store: "main", coverage: "covered" });
  });

  it("records a gap that gaps list shows, and the counters status shows", async () => {
    await run(["lookup", "billing", "owner"]);
    const gaps = await run(["gaps", "list"]);
    expect(gaps.out).toMatch(
      /^1 knowledge gap:\n\ngap-\S+ {2}open {2}main: bill owner \(concept services\/service-b\)\n {2}asked 1 time, /,
    );
    expect(JSON.parse((await run(["gaps", "list", "--status", "resolved", "--json"])).out)).toEqual(
      [],
    );
    const status = JSON.parse((await run(["status", "--json"])).out);
    expect(status).toMatchObject({
      config: store,
      stateDir: join(root, "state"),
      stores: [
        {
          id: "main",
          root: store,
          managed: false,
          errors: 0,
          warnings: 2,
          attestations: { attested: 1, lapsing: 0, lapsed: 0 },
        },
      ],
      lookups: { total: 1, notCovered: 1, researchNeeded: 1, days: 1 },
      gaps: { open: 1, total: 1 },
    });
    const text = (await run(["status"])).out;
    expect(text).toContain("Knowledge gaps: 1 open, 1 in all.");
    expect(text).toContain("\n    1 attested fact, 0 lapsing within 30 days, 0 lapsed\n");
  });

  it("confines the lookup to the --within prefixes, given more than once", async () => {
    const keys = async (...within: string[]) => {
      const args = within.flatMap((w) => ["--within", w]);
      const out = await run(["lookup", "service", "port", "--limit", "20", "--json", ...args]);
      return (JSON.parse(out.out).facts as Array<{ key: string }>).map((f) => f.key);
    };
    const all = await keys();
    expect(all.some((k) => k.startsWith("services/"))).toBe(true);
    expect(all.some((k) => !k.startsWith("services/service-a#"))).toBe(true);
    const one = await keys("services/service-a");
    expect(one.length).toBeGreaterThan(0);
    expect(one.every((k) => k.startsWith("services/service-a#"))).toBe(true);
    const two = await keys("services/service-a", "services/service-b/");
    expect(two.every((k) => /^services\/service-[ab]#/.test(k))).toBe(true);
    expect(two.some((k) => k.startsWith("services/service-b#"))).toBe(true);
    const refused = await run(["lookup", "port", "--within", "/services"]);
    expect([refused.code, refused.err]).toEqual([
      EXIT.error,
      "silica: A 'within' prefix must not start with '/': /services\n",
    ]);
  });

  it("adds a search with each --also, answered in one call, each fact naming its search", async () => {
    const out = await run([
      "lookup",
      "service-a",
      "port",
      "--also",
      "service-b rate limit",
      "--limit",
      "4",
    ]);
    expect(out.code).toBe(EXIT.ok);
    expect(out.out).toContain('(services/service-a#port) [search: "service-a port"]');
    expect(out.out).toContain('[search: "service-b rate limit"]');
    const json = JSON.parse(
      (await run(["lookup", "service-a port", "--also", "service-b rate limit", "--json"])).out,
    );
    expect(json.queries.map((q: { query: string }) => q.query)).toEqual([
      "service-a port",
      "service-b rate limit",
    ]);
    // Without --also the words are one search, as before.
    expect(JSON.parse((await run(["lookup", "service-a", "port", "--json"])).out).queries).toBe(
      undefined,
    );
    const many = [
      "lookup",
      "a",
      ...Array.from({ length: 8 }, (_, i) => ["--also", `q${i}`]).flat(),
    ];
    expect((await run(many)).err).toContain("silica: lookup takes at most 8 searches in all.\n");
    expect((await run(["lookup", "a", "--also", " "])).err).toContain(
      "silica: --also needs a query.\n",
    );
  });

  it("names an unknown store", async () => {
    const result = await run(["lookup", "x", "--store", "other"]);
    expect([result.code, result.err]).toEqual([EXIT.error, "silica: Unknown store: other.\n"]);
  });
});

describe("verify", () => {
  it("exits 0 when every fact checked is verified or attested", async () => {
    const result = await run(["verify", "--all"]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.out).toContain("5 facts checked, 0 not verified or attested.");
    expect(result.out).toContain("[ATTESTED until 2099-01-01T00:00:00Z]");
    expect(result.out).toContain(
      "\nNot checked, the store holds a placeholder (1):\n  services/service-b#owner\n",
    );
    expect(result.out).toContain(
      "\nNot checked, no verification mode (2):\n  glossary/deployments#body\n  guides/onboarding#body\n",
    );
    expect(result.out).not.toContain("does not exist");
  });

  it("exits 1 on drift and shows the live value", async () => {
    await replace(join(store, "snapshots/service-a/config.json"), "8787", "9090");
    const result = await run(["verify", "--all"]);
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain(
      "[UNVERIFIED: source changed] service-a (services/service-a#port)",
    );
    expect(result.out).toContain("  Live value: 9090");
  });

  it("exits 1 for an unknown fact key, and reports keys as JSON", async () => {
    const result = await run(["verify", "services/service-a#port", "nope#x", "--json"]);
    expect(result.code).toBe(EXIT.failed);
    expect(JSON.parse(result.out)).toMatchObject({
      ok: false,
      facts: [{ key: "services/service-a#port", ok: true }],
      unknown: ["nope#x"],
    });
  });

  it("exits 1 for a fact without a source when it is named", async () => {
    const result = await run(["verify", "guides/onboarding#body"]);
    expect(result.code).toBe(EXIT.failed);
  });

  it("writes nothing to the state directory", async () => {
    expect((await run(["verify", "--all"])).code).toBe(EXIT.ok);
    await expect(readdir(join(root, "state"))).rejects.toThrow();
  });
});

describe("configuration", () => {
  it("explains how to point at a store when none is found", async () => {
    const result = await run(["status"], {
      cwd: root,
      env: { SILICA_HOME: join(root, "no-registry") },
    });
    expect(result.code).toBe(EXIT.error);
    expect(result.err).toContain("No Silica configuration was found");
  });

  it("uses --config, and reports a broken configuration", async () => {
    await writeFile(
      join(root, "d.yaml"),
      `stores:\n  - { id: other, path: ${JSON.stringify(store)} }\nstate: state\n`,
    );
    const status = JSON.parse((await run(["status", "--json", "--config", "../d.yaml"])).out);
    expect(status.stores[0].id).toBe("other");
    expect(status.stateDir).toBe(join(root, "state"));

    await writeFile(join(root, "bad.yaml"), "stores: 3\n");
    const bad = await run(["status", "--config", join(root, "bad.yaml")]);
    expect(bad.code).toBe(EXIT.error);
    expect(bad.err).toContain("is not a valid Silica configuration");
  });
});

describe("research run", () => {
  const finding: Finding = {
    value: "team-x",
    source: { kind: "file", path: "snapshots/service-b/owner.markdown" },
  };
  const adapter: Researcher = { research: async () => [finding] };

  it("says there is nothing to run without an adapter", async () => {
    await run(["lookup", "service-b", "owner", "--limit", "1"]);
    const r = await run(["research", "run"]);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("No research adapter is configured");
    expect((await run(["research"])).code).toBe(EXIT.error);
    expect((await run(["research", "run", "--limit", "0"])).code).toBe(EXIT.error);
  });

  it("sends the findings through the gate and reports each gap", async () => {
    await replace(join(store, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
    await writeFile(
      join(store, "snapshots/service-b/owner.markdown"),
      "# Owner\n\nOwner: team-x\n",
    );
    await run(["lookup", "service-b", "owner", "--limit", "1"]);
    const r = await run(["research", "run"], { researcher: adapter });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/in-progress/);
    expect(r.out).toContain("1 found, 1 accepted by the gate.");
    const json = JSON.parse(
      (await run(["research", "run", "--json"], { researcher: adapter })).out,
    );
    expect(json).toMatchObject({ store: "main", gaps: [], remaining: 0 });
  });

  it("says why a store that cannot be written to was not researched", async () => {
    await run(["lookup", "service-b", "owner", "--limit", "1"]);
    const r = await run(["research", "run"], { researcher: adapter });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain("Nothing was researched");
  });

  it("lists a gap that needs the allowlist extended, with the host", async () => {
    await replace(join(store, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
    await run(["lookup", "service-b", "owner", "--limit", "1"]);
    const elsewhere: Researcher = {
      research: async () => [
        { value: "team-x", source: { kind: "http", url: "https://wiki.example.org/owners" } },
      ],
    };
    const r = await run(["research", "run"], { researcher: elsewhere });
    expect(r.out).toContain("allow wiki.example.org");
    const gaps = await run(["gaps", "list", "--status", "needs-allowlist"]);
    expect(gaps.out).toContain("needs the host wiki.example.org");
  });
});

describe("propose", () => {
  const KEY = "services/service-b#retention";
  const args = (repo: string) => [
    "propose",
    KEY,
    "--repo",
    repo,
    "--path",
    "README.md",
    "--append",
    "Retention",
    "--text",
    "Request logs are kept for 30 days.",
  ];

  it("is refused where no repositories are listed", async () => {
    const result = await run(args("https://git.example.com/team-x/service-b"));
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain("refused (not-configured)");
  });

  it("refuses a repository the deployment does not list, and status shows the listed ones", async () => {
    const config = join(root, "silica.config.yaml");
    await writeFile(
      config,
      `stores:\n  - { id: main, path: store }\nstate: state\nupstream:\n  repos:\n    - { repo: https://git.example.com/team-x/service-b, writer: gitlab }\n`,
    );
    const result = await run([
      ...args("https://git.example.com/team-x/other"),
      "--config",
      config,
      "--json",
    ]);
    expect(result.code).toBe(EXIT.failed);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: "refused", reason: "repo-not-listed" });
    const status = await run(["status", "--config", config]);
    expect(status.out).toContain(
      "Upstream proposals to: https://git.example.com/team-x/service-b.",
    );
  });
});

describe("promote", () => {
  it("needs one fact and at most one source", async () => {
    for (const args of [
      ["promote"],
      ["promote", "a#b", "c#d"],
      ["promote", "a#b", "--file", "x.md", "--url", "https://docs.example.com/x"],
      ["promote", "a#b", "--path", "README.md"],
    ]) {
      expect((await run(args)).code).toBe(EXIT.error);
    }
  });

  it("refuses a fact that does not rest on a person's word, and a source the store does not allow", async () => {
    const checked = await run(["promote", "services/service-b#rate-limit", "--json"]);
    expect(checked.code).toBe(EXIT.failed);
    expect(JSON.parse(checked.out)).toMatchObject({ outcome: "rejected", reason: "not-attested" });
    const elsewhere = await run([
      "promote",
      "services/service-b#retention",
      "--file",
      "docs/README.md",
    ]);
    expect(elsewhere.code).toBe(EXIT.failed);
    expect(elsewhere.out).toContain("refused (source-not-allowed)");
    expect(elsewhere.out).toContain(
      'To allow it, add to sources.allow: {"kind":"file","path":"docs/README.md"}',
    );
  });
});
