import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, loadDeploymentConfig, type PinReport } from "../src/index.ts";
import { git } from "./repos.ts";

const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");
const NOW = Date.parse("2026-11-15T10:00:00Z");

let root: string;
const engines: Engine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    await e.settled();
    e.close();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function start(config: string): Promise<Engine> {
  await writeFile(join(root, "silica.config.yaml"), config);
  const engine = await Engine.start({
    ...(await loadDeploymentConfig(join(root, "silica.config.yaml"))),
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

/** A copy of the fixture store, an engine over it, and the path of the copy. */
async function deploy(): Promise<{ engine: Engine; store: string }> {
  root = await mkdtemp(join(tmpdir(), "silica-pin-"));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  const engine = await start("stores:\n  - { id: main, path: store }\nstate: state\n");
  return { engine, store };
}

const read = (path: string) => readFile(path, "utf8");

/** service-b's block-style pin, as the fixture has it. */
const BLOCK_PIN = [
  "      pin:",
  "        sha256: 73b7814ee12b1c2025a3cc6f44f0e0ac26404f3c58498853e89ded2499be6a33",
  '        at: "2026-11-01T10:00:00Z"',
  "        fact: 0385944a1b9d248fcbd039ada5f0dfe427fea7d70533c8ae80f21a36d4dd49ef",
  "",
].join("\n");

function fact(report: PinReport, key: string) {
  const found = report.facts.find((f) => f.key === key);
  if (!found) throw new Error(`no ${key} in ${report.facts.map((f) => f.key).join(", ")}`);
  return found;
}

describe("pin", () => {
  it("reports what it would pin and changes nothing without write", async () => {
    const { engine, store } = await deploy();
    const before = await read(join(store, "services/service-b.md"));
    const report = await engine.pin({ facts: "all" });
    expect(fact(report, "services/service-b#rate-limit")).toMatchObject({
      action: "set",
      written: false,
      termCheck: { missing: [] },
    });
    expect(report.files).toEqual([]);
    expect(report.ok).toBe(true);
    expect(await read(join(store, "services/service-b.md"))).toBe(before);
  });

  it("restores the pins of a store whose pins were blanked, and verify passes", async () => {
    const { engine, store } = await deploy();
    const path = join(store, "services/service-b.md");
    const original = await read(path);
    expect(original).toContain(BLOCK_PIN);
    await writeFile(path, original.replace(BLOCK_PIN, ""));

    const report = await engine.pin({ facts: "all", write: true });
    expect(report.ok).toBe(true);
    expect(report.files).toEqual(["services/service-b.md"]);
    expect(fact(report, "services/service-b#rate-limit")).toMatchObject({
      action: "set",
      written: true,
    });
    const written = await read(path);
    expect(written).toMatch(
      /\n {6}pin: \{ sha256: "[0-9a-f]{64}", rev: "sha256:[0-9a-f]{64}", at: "2026-11-15T10:00:00Z", fact: "[0-9a-f]{64}" \}\n/,
    );

    const verified = await engine.verify({ facts: "all" });
    expect(verified.ok).toBe(true);
    expect(
      verified.facts.find((f) => f.key === "services/service-b#rate-limit")?.verdict.level,
    ).toBe("unchanged");
    expect((await engine.check()).errors).toEqual([]);
  });

  it("adds a log.md entry per pin only when the store's write.log is on", async () => {
    const { engine, store } = await deploy();
    const log = await read(join(store, "log.md"));
    await engine.pin({ facts: "all", write: true });
    expect(await read(join(store, "log.md"))).toBe(log);
    engine.close();

    root = await mkdtemp(join(tmpdir(), "silica-pin-"));
    const logged = join(root, "store");
    await cp(FIXTURE, logged, { recursive: true });
    const config = join(logged, ".silica/config.yaml");
    await writeFile(
      config,
      (await read(config)).replace("gate: manual }", "gate: manual, log: true }"),
    );
    const other = await start("stores:\n  - { id: main, path: store }\nstate: state\n");
    const report = await other.pin({ facts: "all", write: true });
    expect(report.files).toContain("log.md");
    expect(await read(join(logged, "log.md"))).toMatch(
      /## 2026-11-15\n\* \*\*Update\*\*: Pinned services\//,
    );
  });

  it("leaves an up-to-date pin alone, so a second run changes nothing", async () => {
    const { engine, store } = await deploy();
    await engine.pin({ facts: "all", derived: true, write: true });
    const files = ["services/service-a.md", "services/service-b.md"];
    const once = await Promise.all(files.map((f) => read(join(store, f))));

    const again = await engine.pin({ facts: "all", derived: true, write: true });
    expect(again.files).toEqual([]);
    expect(again.facts.filter((f) => f.action === "set")).toEqual([]);
    expect(again.facts.filter((f) => f.action === "current")).toHaveLength(4);
    expect(await Promise.all(files.map((f) => read(join(store, f))))).toEqual(once);
  });

  it("rewrites only the pin of a fact whose pin is out of date", async () => {
    const { engine, store } = await deploy();
    await engine.pin({ facts: "all", derived: true, write: true });
    const path = join(store, "services/service-a.md");
    const pinned = await read(path);
    // The source moves, but not the region the facts cite: the hash holds, the revision does not.
    const readme = join(store, "snapshots/service-a/README.markdown");
    await writeFile(readme, `${await read(readme)}\n`);
    const report = await engine.pin({
      facts: ["services/service-a#run-locally"],
      derived: true,
      write: true,
    });
    expect(fact(report, "services/service-a#run-locally").action).toBe("set");
    const now = await read(path);
    const changed = now.split("\n").filter((l, i) => l !== pinned.split("\n")[i]);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain("pin: {");
    expect(pinned.split("\n").length).toBe(now.split("\n").length);
  });

  it("does not pin a fact with a term its source lacks, and says so", async () => {
    const { engine, store } = await deploy();
    const path = join(store, "services/service-b.md");
    const before = await read(path);
    await writeFile(path, before.replace("up to 100 requests", "up to 900 requests"));
    const edited = await read(path);
    const report = await engine.pin({ facts: ["services/service-b#rate-limit"], write: true });
    expect(report.ok).toBe(false);
    expect(fact(report, "services/service-b#rate-limit")).toMatchObject({
      action: "refused",
      reason: "terms-missing",
      termCheck: { missing: ["900 requests"] },
      written: false,
    });
    expect(report.files).toEqual([]);
    expect(await read(path)).toBe(edited);
  });

  it("compares derived facts unless asked to pin them, and refuses what is named but cannot be pinned", async () => {
    const { engine } = await deploy();
    const report = await engine.pin({
      facts: [
        "services/service-a#port",
        "services/service-b#retention",
        "services/service-b#owner",
        "services/nope#x",
      ],
    });
    expect(fact(report, "services/service-a#port")).toMatchObject({
      action: "compared",
      matches: true,
    });
    expect(fact(report, "services/service-b#retention")).toMatchObject({
      action: "refused",
      reason: "attested",
    });
    expect(fact(report, "services/service-b#owner")).toMatchObject({
      action: "refused",
      reason: "no-value",
    });
    expect(report.unknown).toEqual(["services/nope#x"]);
    expect(report.ok).toBe(false);
  });

  it("gives the facts that cite one source the revision it was read at", async () => {
    const { engine } = await deploy();
    const report = await engine.pin({ facts: "all", derived: true });
    const rev = (key: string) => fact(report, key).pin?.rev;
    expect(rev("services/service-a#run-locally")).toBe(rev("services/service-a#build-command"));
    expect(rev("services/service-a#run-locally")).not.toBe(rev("services/service-a#port"));
  });

  it("does not write to a managed clone", async () => {
    root = await mkdtemp(join(tmpdir(), "silica-pin-"));
    const work = join(root, "work");
    await cp(FIXTURE, work, { recursive: true });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "store");
    const remote = join(root, "remote.git");
    git(root, "clone", "-q", "--bare", work, remote);
    const engine = await start(
      `stores:\n  - { id: main, remote: ${JSON.stringify(remote)}, branch: main, refresh: 1h }\nstate: state\n`,
    );
    await expect(engine.pin({ facts: "all", write: true })).rejects.toThrow(/managed clone/);
    await expect(engine.pin({ facts: "all" })).resolves.toMatchObject({ write: false });
  });
});
