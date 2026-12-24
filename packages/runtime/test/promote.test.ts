import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, loadDeploymentConfig, type PromoteResult } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");
const KEY = "services/service-b#retention";
const CONCEPT = "services/service-b.md";
const README = { kind: "file", path: "snapshots/service-b/README.md" };
const SECTION = { kind: "md-section", heading: "Retention" };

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

/** The fixture store in recipe mode (so the change shows up as data), with a README for service-b. */
async function deploy(readme?: string): Promise<Engine> {
  root = await mkdtemp(join(tmpdir(), "silica-promote-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  await replace(join(store, ".silica/config.yaml"), "mode: disabled", "mode: recipe");
  // Where the person said it, which the promoted fact's footnote keeps.
  await replace(
    join(store, CONCEPT),
    'expires: "2027-11-01T10:00:00Z" }',
    'expires: "2027-11-01T10:00:00Z", ref: "team-x meeting notes" }',
  );
  if (readme !== undefined) await writeFile(join(store, README.path), readme);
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
  return engine;
}

/** The concept file as the change would write it, and the pull request. */
function written(r: PromoteResult): { file: string; title: string } {
  const ops = r.storeUpdate?.recipe ?? [];
  const file = ops.find((o) => o.op === "create_or_update_file" && o.path === CONCEPT);
  const pr = ops.find((o) => o.op === "create_pull_request");
  return {
    file: file?.op === "create_or_update_file" ? file.content : "",
    title: pr?.op === "create_pull_request" ? pr.title : "",
  };
}

describe("promotion", () => {
  it("makes an attested fact derived when the source holds its text", async () => {
    const engine = await deploy(
      "# service-b\n\n## Retention\n\nRequest logs are kept for 30 days.\n",
    );
    const r = await engine.promote({ fact: KEY, source: README, extract: SECTION });
    expect(r).toMatchObject({ outcome: "accepted", mode: "derived", key: KEY, source: README });
    expect(r.storeUpdate?.status).toBe("recipe");
    const { file, title } = written(r);
    expect(title).toBe(`Check ${KEY} against its source instead of a person's word`);
    const entry = /- id: retention[\s\S]*?(?=\n {4}- id:)/.exec(file)?.[0] ?? "";
    expect(entry).toContain("mode: derived");
    expect(entry).toContain("md-section");
    expect(entry).not.toContain("attest");
    // The section cites the source, and the source's footnote keeps where the person said it.
    expect(file).toMatch(/Request logs are kept for 30 days\.\[\^[a-z0-9-]+\]/);
    expect(file).toContain("first a person's word, said at team-x meeting notes");
    // Nothing is written until the change is merged.
    expect(await readFile(join(root, "store", CONCEPT), "utf8")).toContain("mode: attested");
  });

  it("pins the fact when the source holds every checkable term", async () => {
    const engine = await deploy(
      "# service-b\n\n## Retention\n\nWe keep request logs for 30 days, then delete them.\n",
    );
    const r = await engine.promote({ fact: KEY, source: README, extract: SECTION });
    expect(r).toMatchObject({ outcome: "accepted", mode: "pinned" });
    const entry = /- id: retention[\s\S]*?(?=\n {4}- id:)/.exec(written(r).file)?.[0] ?? "";
    expect(entry).toContain("mode: pinned");
    expect(entry).toContain("sha256");
    expect(entry).not.toContain("attest");
  });

  it("changes nothing when the source does not hold the value yet", async () => {
    const engine = await deploy(
      "# service-b\n\n## Retention\n\nRequest logs are kept for 7 days.\n",
    );
    const r = await engine.promote({ fact: KEY, source: README, extract: SECTION });
    expect(r.outcome).toBe("rejected");
    expect(["not-in-source", "no-terms"]).toContain(r.reason);
    expect(r.detail).toContain("merged");
    expect(r.storeUpdate).toBeUndefined();
  });

  it("refuses a fact that does not rest on a person's word, or is not there", async () => {
    const engine = await deploy("# service-b\n");
    expect(
      await engine.promote({ fact: "services/service-b#rate-limit", source: README }),
    ).toMatchObject({ outcome: "rejected", reason: "not-attested" });
    expect(
      await engine.promote({ fact: "services/service-b#nothing", source: README }),
    ).toMatchObject({ outcome: "rejected", reason: "unknown-fact" });
  });

  it("refuses a source the store does not allow, naming the rule that would", async () => {
    const engine = await deploy();
    const file = await engine.promote({
      fact: KEY,
      source: { kind: "file", path: "docs/README.md" },
    });
    expect(file).toMatchObject({
      outcome: "refused",
      reason: "source-not-allowed",
      allow: { list: "sources.allow", rule: { kind: "file", path: "docs/README.md" } },
    });
    const git = await engine.promote({
      fact: KEY,
      source: { kind: "git", repo: "https://git.example.com/team-y/service-b", path: "README.md" },
    });
    expect(git.allow).toEqual({
      list: "sources.allow",
      rule: { kind: "git", host: "git.example.com", repo: "team-y/service-b", path: "README.md" },
    });
  });

  it("looks where the fact was proposed upstream, and needs a source otherwise", async () => {
    const engine = await deploy();
    expect(await engine.promote({ fact: KEY })).toMatchObject({
      outcome: "rejected",
      reason: "no-source",
    });
    await engine.state.putUpstream({
      store: "main",
      key: KEY,
      repo: "https://git.example.com/team-x/service-b",
      path: "README.md",
      heading: "Retention",
      level: 2,
      base: "main",
      branch: "silica/upstream-x-12345678",
      at: "2026-11-10T00:00:00Z",
    });
    const r = await engine.promote({ fact: KEY });
    // The tests have no network, so the read fails; what matters is where it looked.
    expect(r).toMatchObject({
      reason: "source-unreachable",
      source: {
        kind: "git",
        repo: "https://git.example.com/team-x/service-b",
        path: "README.md",
        ref: "main",
      },
    });
  });
});
