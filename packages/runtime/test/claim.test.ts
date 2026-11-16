import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, loadDeploymentConfig } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-12T12:00:00Z");

let root: string;
const roots: string[] = [];
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function deploy(mode?: string, readOnly = false): Promise<{ engine: Engine; store: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-claim-"));
  roots.push(root);
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  if (mode !== undefined) {
    const config = join(store, ".silica/config.yaml");
    const text = await readFile(config, "utf8");
    await writeFile(config, text.replace("mode: disabled", `mode: ${mode}`));
  }
  await writeFile(
    join(root, "silica.config.yaml"),
    "stores:\n  - { id: main, path: store }\nstate: state\n",
  );
  const loaded = await loadDeploymentConfig(join(root, "silica.config.yaml"));
  const engine = await Engine.start({
    ...loaded,
    ...(readOnly ? { readOnly } : {}),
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

describe("checkClaim", () => {
  it("says a value the source reproduces is supported, and writes nothing", async () => {
    const { engine, store } = await deploy("recipe");
    const before = await readFile(join(store, "services/service-a.md"), "utf8");
    const r = await engine.checkClaim({ value: "npm run build", source: README });
    expect(r).toMatchObject({ store: "main", outcome: "supported", mode: "derived" });
    expect(await readFile(join(store, "services/service-a.md"), "utf8")).toBe(before);
    expect((await engine.state.listGaps()).length).toBe(0);
  });

  it("names the terms a source lacks", async () => {
    const { engine } = await deploy();
    const r = await engine.checkClaim({
      value: "The server listens on port 9999.",
      source: README,
    });
    expect(r).toMatchObject({ outcome: "unsupported", reason: "not-in-source" });
    expect(r.missingTerms?.join(" ")).toContain("9999");
  });

  it("refuses a source off the allowlist before fetching, and an attested source", async () => {
    const { engine } = await deploy();
    const off = await engine.checkClaim({
      value: "x",
      source: { kind: "http", url: "https://example.org/a" },
    });
    expect(off).toMatchObject({ outcome: "refused", reason: "source-not-allowed" });
    const attested = await engine.checkClaim({ value: "x", source: { kind: "attested" } });
    expect(attested).toMatchObject({ outcome: "refused", reason: "invalid" });
    expect(await engine.checkClaim({ value: " ", source: README })).toMatchObject({
      outcome: "refused",
      reason: "invalid",
    });
  });

  it("reports an extractor that finds nothing", async () => {
    const { engine } = await deploy();
    const r = await engine.checkClaim({
      value: "npm run build",
      source: README,
      extract: { kind: "md-section", heading: "No such heading" },
    });
    expect(r).toMatchObject({ outcome: "unsupported", reason: "extract-failed" });
  });
});

describe("writePolicies", () => {
  it("reports whether a change would be made", async () => {
    const off = await deploy();
    expect((await off.engine.writePolicies())[0]).toMatchObject({
      store: "main",
      policy: { mode: "disabled", allowed: false },
    });
    const recipe = await deploy("recipe");
    expect((await recipe.engine.writePolicies())[0]).toMatchObject({
      policy: { mode: "recipe", allowed: true },
    });
  });

  it("allows nothing in a read-only engine, whatever the store says", async () => {
    // The fixture's `confirm: never` writes without asking, unless the engine is read-only.
    const open = await deploy("local");
    expect((await open.engine.writePolicies())[0]).toMatchObject({
      policy: { mode: "local", allowed: true },
    });
    const sure = await deploy("local", true);
    expect((await sure.engine.writePolicies())[0]).toMatchObject({
      policy: { mode: "disabled", allowed: false },
    });
  });
});
