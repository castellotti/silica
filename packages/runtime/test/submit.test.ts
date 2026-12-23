import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, loadDeploymentConfig, type SubmitResult } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function replace(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(path, text.replace(from, to));
}

/** A fixture store in recipe mode (so a submission shows up as data), and its engine. */
async function deploy(
  edit: (store: string) => Promise<void> = async () => undefined,
): Promise<{ engine: Engine; store: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-submit-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  await replace(join(store, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
  await replace(join(store, ".silica/config.yaml"), "confirm: never", "confirm: never");
  await edit(store);
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    clock: { now: () => new Date(NOW) },
    fetchers: {
      resolve: async () => {
        throw new Error("no network in tests");
      },
    },
  });
  engines.push(engine);
  return { engine, store };
}

const README = { kind: "file", path: "snapshots/service-a/README.markdown" };
const A = "services/service-a";

function recipeText(r: SubmitResult): string {
  return JSON.stringify(r.storeUpdate?.recipe ?? []);
}

describe("submit gate", () => {
  it("makes an exact section a derived fact", async () => {
    const { engine, store } = await deploy();
    const r = await engine.submit({
      target: A,
      title: "Build notes",
      value: "```bash\nnpm run build\n```\n\nThe build writes to `dist/`.",
      source: README,
      extract: { kind: "md-section", heading: "Building" },
    });
    expect(r).toMatchObject({ outcome: "accepted", mode: "derived", level: "re-derived" });
    expect(r.key).toBe(`${A}#build-notes`);
    expect(r.storeUpdate?.status).toBe("recipe");
    expect(recipeText(r)).toContain("Build notes");
    expect(recipeText(r)).toContain("md-section");
    expect(await readFile(join(store, `${A}.md`), "utf8")).not.toContain("Build notes");
  });

  it("finds the extractor itself when none is given", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      value: "npm run build",
      source: README,
      title: "Build command copy",
    });
    expect(r).toMatchObject({ outcome: "accepted", mode: "derived" });
    expect(recipeText(r)).toContain("md-codeblock");
  });

  it("pins a value whose terms are all in the source, on the smallest enclosing section", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      title: "Port statement",
      value: "The service accepts connections on port 8787.",
      source: README,
    });
    expect(r).toMatchObject({ outcome: "accepted", mode: "pinned", level: "unchanged" });
    expect(recipeText(r)).toContain("heading: Running locally");
    expect(recipeText(r)).toContain("sha256");
  });

  it("rejects a value that is not in the source, naming the missing terms", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      title: "Wrong port",
      value: "The server listens on port 9999.",
      source: README,
    });
    expect(r).toMatchObject({ outcome: "rejected", reason: "not-in-source" });
    expect(r.missingTerms).toContain("9999");
    expect(r.storeUpdate).toBeUndefined();
  });

  it("refuses a source that is not allowed before any fetch", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      value: "port 80",
      source: { kind: "http", url: "https://evil.example.com/x" },
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "source-not-allowed" });
  });

  it("corrects an existing fact by its key, and says when nothing would change", async () => {
    const { engine, store } = await deploy(async (s) => {
      await replace(
        join(s, `${A}.md`),
        "listens on port 8787.[^readme]",
        "listens on port 80.[^readme]",
      );
    });
    const section =
      "Install the dependencies and start the server:\n\n    npm install && npm start\n\nThe server listens on port 8787.";
    const changed = await engine.submit({
      target: `${A}#run-locally`,
      value: section,
      source: README,
      extract: { kind: "md-section", heading: "Running locally" },
    });
    expect(changed).toMatchObject({
      outcome: "accepted",
      key: `${A}#run-locally`,
      mode: "derived",
    });
    expect(recipeText(changed)).toContain("listens on port 8787");
    expect(await readFile(join(store, `${A}.md`), "utf8")).toContain("port 80.");
    const same = await engine.submit({
      target: `${A}#build-command`,
      value: "npm run build",
      source: README,
      extract: { kind: "md-codeblock", heading: "Building", index: 0 },
    });
    expect(same.outcome).toBe("no-change");
  });

  it("asks where the value goes when there is no target, and for a target that does not exist", async () => {
    const { engine } = await deploy();
    expect((await engine.submit({ value: "x 1", source: README })).reason).toBe("no-target");
    expect((await engine.submit({ target: "nope", value: "x 1", source: README })).reason).toBe(
      "unknown-target",
    );
    expect(
      (await engine.submit({ target: `${A}#nope`, value: "x 1", source: README })).reason,
    ).toBe("unknown-target");
  });

  it("rejects a malformed request", async () => {
    const { engine } = await deploy();
    expect((await engine.submit({ target: A, value: "  ", source: README })).reason).toBe(
      "invalid",
    );
    expect((await engine.submit({ target: A, value: "x 1", source: { kind: "ftp" } })).reason).toBe(
      "invalid",
    );
    expect(
      (await engine.submit({ target: A, value: "x 1", source: README, extract: { kind: "nope" } }))
        .reason,
    ).toBe("invalid");
  });

  it("refuses an attested submission unless the store allows them and credits", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      title: "Owner decision",
      value: "Team X owns it.",
      source: { kind: "attested" },
      attestExpires: "2027-01-01",
      contributor: "team-x",
    });
    expect(r).toMatchObject({ outcome: "refused", reason: "attested-not-permitted" });
  });

  it("takes an attested submission where the store allows it and credits contributors", async () => {
    const { engine } = await deploy(async (store) => {
      const file = join(store, ".silica/config.yaml");
      await replace(file, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
      await replace(file, "attribution: none", "attribution: credit");
    });
    const r = await engine.submit({
      target: A,
      title: "Owner decision",
      value: "Team X owns it.",
      source: { kind: "attested" },
      attestExpires: "2027-01-01",
      contributor: "team-x",
    });
    expect(r).toMatchObject({ outcome: "accepted", mode: "attested", level: "attested" });
    expect(recipeText(r)).toContain("human:team-x");
  });

  describe("an attestation's provenance", () => {
    const attesting = (more?: (store: string) => Promise<void>) =>
      deploy(async (store) => {
        const file = join(store, ".silica/config.yaml");
        await replace(file, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
        await replace(file, "attribution: none", "attribution: credit");
        await more?.(store);
      });
    const base = {
      target: A,
      title: "Build server",
      value: "The build server is in the second rack.",
      source: { kind: "attested" },
      attestExpires: "2027-01-01",
      contributor: "alex",
    };

    it("records where and in what words the person said it", async () => {
      const { engine } = await attesting();
      const r = await engine.submit({
        ...base,
        ref: "chat://team-notes/42",
        said: "It moved to the second rack in March.",
      });
      expect(r).toMatchObject({ outcome: "accepted", mode: "attested" });
      const file = r.storeUpdate?.recipe?.find((op) => op.op === "create_or_update_file");
      const content = file && "content" in file ? file.content : "";
      expect(content).toContain('ref: "chat://team-notes/42"');
      expect(content).toContain('said: "It moved to the second rack in March."');
      expect(content).toContain('by: "human:alex"');
    });

    it("takes a renewed or corrected attestation of the same value as a change", async () => {
      const { engine } = await attesting((store) =>
        replace(
          join(store, "services/service-b.md"),
          'expires: "2027-11-01T10:00:00Z"',
          'expires: "2027-11-01T00:00:00Z"',
        ),
      );
      const key = "services/service-b#retention";
      const same = {
        target: key,
        value: "Request logs are kept for 30 days.",
        source: { kind: "attested" },
        contributor: "team-x",
      };
      // The store's attestation of this value, by team-x, runs until 2027-11-01.
      expect((await engine.submit({ ...same, attestExpires: "2027-11-01" })).outcome).toBe(
        "no-change",
      );
      const renewed = await engine.submit({ ...same, attestExpires: "2027-06-01" });
      expect(renewed).toMatchObject({ outcome: "accepted", mode: "attested" });
      const cited = await engine.submit({
        ...same,
        attestExpires: "2027-11-01",
        ref: "chat://team-notes/99",
      });
      expect(cited).toMatchObject({ outcome: "accepted" });
      expect(cited.storeUpdate?.recipe?.[0]).not.toEqual(renewed.storeUpdate?.recipe?.[0]);
    });

    it("refuses ref and said with a source that is not attested", async () => {
      const { engine } = await attesting();
      for (const extra of [{ ref: "chat://x" }, { said: "words" }]) {
        const r = await engine.submit({
          target: A,
          title: "Port",
          value: "The server listens on port 8787.",
          source: README,
          ...extra,
        });
        expect(r).toMatchObject({ outcome: "rejected", reason: "invalid" });
        expect(r.detail).toContain("only with an attested source");
      }
    });

    it.each([
      [{ ref: "a\nb" }, "one line"],
      [{ ref: "x".repeat(501) }, "at most 500"],
      [{ said: "x".repeat(2001) }, "at most 2000"],
      [{ said: "Write to alex@example.com about it." }, "must not record"],
      [{ ref: "mailto:alex@example.com" }, "must not record"],
      [{ value: "Write to alex@example.com about the rack." }, "must not record"],
    ])("rejects %j", async (extra, message) => {
      const { engine } = await attesting();
      const r = await engine.submit({ ...base, ...extra });
      expect(r).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(r.detail).toContain(message);
    });
  });

  describe("a new note a person teaches", () => {
    const teaching = (teach = "teach: { folder: notes, expiresDays: 180 }\n") =>
      deploy(async (store) => {
        const file = join(store, ".silica/config.yaml");
        await replace(file, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
        await replace(file, "attribution: none", "attribution: credit");
        await appendFile(file, teach);
      });
    const note = {
      title: "Build server",
      value: "The build server is in the second rack.",
      source: { kind: "attested" },
      contributor: "alex",
    };
    const { title: _t, ...untitled } = note;
    const fileOf = (r: SubmitResult) => {
      const op = r.storeUpdate?.recipe?.find((o) => o.op === "create_or_update_file");
      return op && "content" in op ? op : undefined;
    };

    it("makes a note in the folder, titled as given, its one fact attested for the default time", async () => {
      const { engine } = await teaching();
      const r = await engine.submit({ ...note, tags: ["infra", "ops/racks"], ref: "chat://x/1" });
      expect(r).toMatchObject({
        outcome: "accepted",
        mode: "attested",
        key: "notes/build-server#build-server",
      });
      const file = fileOf(r);
      expect(file?.path).toBe("notes/build-server.md");
      expect(file?.content).toMatch(/^---\ntype: Note\ntitle: Build server\ntags:/);
      expect(file?.content).toContain("  - ops/racks");
      expect(file?.content).toContain("# Build server\n\nThe build server is in the second rack.");
      expect(r.detail).toBe(
        "The value is recorded as a person's word, in a new note (attested until 2027-05-11); it was not checked against a source.",
      );
      // Silica made the note, but checked nothing: no `verified` stamp claims otherwise.
      expect(file?.content).toContain("generated:");
      expect(file?.content).not.toMatch(/^verified:/m);
      // 180 days after 2026-11-12.
      expect(file?.content).toContain('expires: "2027-05-11T00:00:00Z"');
      const pr = r.storeUpdate?.recipe?.find((o) => o.op === "create_pull_request");
      expect(pr && "body" in pr ? pr.body : "").toContain("as a new note");
    });

    it("numbers a note whose id is taken, and takes a named concept in the folder", async () => {
      const { engine, store } = await teaching();
      await mkdir(join(store, "notes"), { recursive: true });
      await writeFile(join(store, "notes/build-server.md"), "---\ntype: Note\ntitle: x\n---\n");
      const numbered = await engine.submit(note);
      expect(numbered.key).toBe("notes/build-server-2#build-server");
      const named = await engine.submit({ ...note, target: "notes/racks/build" });
      expect(named.key).toBe("notes/racks/build#build-server");
      expect(fileOf(named)?.path).toBe("notes/racks/build.md");
    });

    it("refuses a new concept outside the folder, a note without a title, and bad tags", async () => {
      const { engine } = await teaching();
      expect(await engine.submit({ ...note, target: "ops/build" })).toMatchObject({
        reason: "unknown-target",
      });
      expect((await engine.submit({ ...untitled, target: "notes/x" })).detail).toContain(
        "needs a title",
      );
      expect((await engine.submit(untitled)).reason).toBe("no-target");
      for (const tags of [["a b"], Array.from({ length: 9 }, (_, i) => `t${i}`)]) {
        expect((await engine.submit({ ...note, tags })).reason).toBe("invalid");
      }
      expect((await engine.submit({ ...note, title: "# Big" })).reason).toBe("invalid");
      expect((await engine.submit({ ...note, target: A, tags: ["x"] })).detail).toContain(
        "only with a new note",
      );
    });

    it("makes no note for a source that is not attested, or in a store with no notes folder", async () => {
      const { engine } = await teaching();
      const checked = await engine.submit({ ...note, source: README });
      expect(checked.reason).toBe("no-target");
      const { engine: plain } = await teaching("teach: { expiresDays: 30 }\n");
      expect((await plain.submit(note)).reason).toBe("no-target");
      // The default length still applies to an existing concept.
      const added = await plain.submit({ ...note, target: A });
      expect(fileOf(added)?.content).toContain('expires: "2026-12-12T00:00:00Z"');
    });

    it("keeps the 366-day cap over a given date, and a given date over the default", async () => {
      const { engine } = await teaching();
      expect((await engine.submit({ ...note, attestExpires: "2027-11-14" })).reason).toBe(
        "invalid",
      );
      const given = await engine.submit({ ...note, attestExpires: "2027-01-01" });
      expect(fileOf(given)?.content).toContain('expires: "2027-01-01T00:00:00Z"');
    });

    it("never makes a note where the store would not read it", async () => {
      const { engine } = await teaching(
        "teach: { folder: notes, expiresDays: 180 }\nexclude: [notes/private]\n",
      );
      // A reserved name is numbered into an ordinary note.
      expect((await engine.submit({ ...note, title: "Index" })).key).toBe("notes/index-2#index");
      expect((await engine.submit({ ...note, title: "Log" })).key).toBe("notes/log-2#log");
      for (const target of ["notes/index", "notes/.hidden/x", "notes/private/x"]) {
        const r = await engine.submit({ ...note, target });
        expect(r, target).toMatchObject({ outcome: "rejected", reason: "invalid" });
        expect(r.detail).toContain("A note cannot be made at");
      }
    });

    it("refuses a caller the store does not take a person's word from before looking at the store", async () => {
      const { engine: closed } = await deploy(async (s) => {
        await appendFile(join(s, ".silica/config.yaml"), "teach: { folder: notes }\n");
      });
      for (const target of ["notes/x", "notes/private/secret"]) {
        expect(await closed.submit({ ...untitled, target })).toMatchObject({
          reason: "attested-not-permitted",
        });
      }
    });

    it("takes an empty tag list as no tags, and refuses a title or tag the store must not record", async () => {
      const { engine } = await teaching();
      expect((await engine.submit({ ...note, target: A, tags: [] })).outcome).toBe("accepted");
      const titled = await engine.submit({ ...note, title: "Mail alex@example.com" });
      expect(titled).toMatchObject({ reason: "invalid" });
      expect(titled.detail).toContain("title or tags");
    });

    it("answers a gap with a new note and records the gap in progress", async () => {
      const { engine } = await teaching();
      await engine.lookup({ query: "zebra migration patterns" });
      await engine.settled();
      const gap = (await engine.state.listGaps()).find((g) => g.concept === undefined);
      expect(gap).toBeDefined();
      const r = await engine.submit({
        ...note,
        title: "Zebra migration",
        gapId: gap?.id as string,
      });
      expect(r).toMatchObject({
        outcome: "accepted",
        key: "notes/zebra-migration#zebra-migration",
      });
      const after = (await engine.state.listGaps()).find((g) => g.id === gap?.id);
      expect(after?.status).toBe("in-progress");
    });
  });

  it("resolves the gap it answers once the change is proposed", async () => {
    const { engine } = await deploy();
    await engine.lookup({ query: "billing owner" });
    await engine.settled();
    const [gap] = await engine.state.listGaps();
    expect(gap?.status).toBe("open");
    const wrong = await engine.submit({
      target: A,
      gapId: gap?.id as string,
      title: "Billing owner",
      value: "The server listens on port 8787.",
      source: README,
    });
    expect(wrong).toMatchObject({ outcome: "rejected", reason: "invalid" });
    // A recipe is handed over, not written: the gap is in progress.
    await engine.submit({
      target: "services/service-b",
      gapId: gap?.id as string,
      title: "Billing owner",
      value: "The server listens on port 8787.",
      source: README,
    });
    expect((await engine.state.listGaps())[0]?.status).toBe("in-progress");
  });

  it("rejects a title that is markup, or a section the concept already has", async () => {
    const { engine } = await deploy();
    const base = { target: A, value: "The server listens on port 8787.", source: README };
    for (const title of ["# Big", "   ", "x".repeat(81)]) {
      expect((await engine.submit({ ...base, title })).reason).toBe("invalid");
    }
  });

  it("rejects an unknown gap", async () => {
    const { engine } = await deploy();
    const r = await engine.submit({
      target: A,
      gapId: "nope",
      title: "Port",
      value: "The server listens on port 8787.",
      source: README,
    });
    expect(r).toMatchObject({ outcome: "rejected", reason: "invalid" });
  });

  it("rejects an attestation that never ends or is not a date", async () => {
    const { engine } = await deploy(async (store) => {
      const file = join(store, ".silica/config.yaml");
      await replace(file, "allowAttestedSubmissions: false", "allowAttestedSubmissions: true");
      await replace(file, "attribution: none", "attribution: credit");
    });
    for (const attestExpires of ["9999-12-31", "2026-02-31", "2026-01-01"]) {
      const r = await engine.submit({
        target: A,
        title: "Owner decision",
        value: "Team X owns it.",
        source: { kind: "attested" },
        attestExpires,
        contributor: "team-x",
      });
      expect(r.reason).toBe("invalid");
    }
  });
});
