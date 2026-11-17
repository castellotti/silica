import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type CachedVerdict, type FactKey, gapId, PrivacyError } from "@castellotti/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileStateStore, StateLockError } from "../src/index.ts";

const run = promisify(execFile);
const DAY = "2026-11-12";
const KEY = "service-a#port" as FactKey;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "silica-state-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const entry = (detail = "ok"): CachedVerdict => ({
  verdict: {
    level: "re-derived",
    verified: true,
    detail,
    checkedAt: "2026-11-12T10:00:00.000Z",
    cached: false,
  },
  at: "2026-11-12T10:00:00.000Z",
  fact: "f1",
});

async function json(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(dir, name), "utf8"));
}

describe("FileStateStore", () => {
  it("caches one verdict per fact, keyed by store revision", async () => {
    const state = new FileStateStore({ dir });
    expect(await state.getVerdict("main", KEY, "r1")).toBeUndefined();
    await state.putVerdict("main", KEY, "r1", entry("first"));
    expect(await state.getVerdict("main", KEY, "r1")).toEqual(entry("first"));
    expect(await state.getVerdict("main", KEY, "r2")).toBeUndefined();
    expect(await state.getVerdict("other", KEY, "r1")).toBeUndefined();
    await state.putVerdict("main", KEY, "r2", entry("second"));
    expect(await state.getVerdict("main", KEY, "r1")).toBeUndefined();
    expect(await new FileStateStore({ dir }).getVerdict("main", KEY, "r2")).toEqual(
      entry("second"),
    );
  });

  it("adds counters per day and per fact", async () => {
    const state = new FileStateStore({ dir });
    await state.count({ deployment: { lookups: 1, notCovered: 1 } }, DAY);
    await state.count({ deployment: { lookups: 1, researchNeeded: 1 } }, DAY);
    await state.count({ deployment: { lookups: 1 } }, "2026-11-13");
    await state.count(
      {
        facts: [
          { store: "main", key: KEY, lookups: 1, verified: 1 },
          { store: "main", key: KEY, lookups: 1, failed: 1 },
        ],
      },
      DAY,
    );
    expect(await state.counters()).toEqual({
      days: {
        [DAY]: { lookups: 2, notCovered: 1, researchNeeded: 1, submits: 0 },
        "2026-11-13": { lookups: 1, notCovered: 0, researchNeeded: 0, submits: 0 },
      },
      facts: { main: { [KEY]: { lookups: 2, verified: 1, failed: 1 } } },
    });
  });

  it("collapses gaps by store and terms, counts them and reopens closed ones", async () => {
    const state = new FileStateStore({ dir });
    const gap = { store: "main", terms: ["bill", "team"] };
    const first = await state.recordGap(gap, DAY);
    expect(first).toEqual({
      id: gapId("main", ["bill", "team"]),
      store: "main",
      terms: ["bill", "team"],
      firstSeen: DAY,
      lastSeen: DAY,
      count: 1,
      status: "open",
    });
    await state.setGapStatus(first.id, "resolved");
    const again = await state.recordGap({ ...gap, concept: "billing" }, "2026-11-14");
    expect(again).toMatchObject({
      count: 2,
      lastSeen: "2026-11-14",
      status: "open",
      concept: "billing",
    });
    await state.setGapStatus(first.id, "in-progress");
    expect(await state.recordGap(gap, "2026-11-13")).toMatchObject({
      count: 3,
      lastSeen: "2026-11-14",
      status: "in-progress",
    });
    await state.recordGap({ store: "other", terms: ["x"] }, DAY);
    expect((await state.listGaps({ store: "main" })).map((g) => g.count)).toEqual([3]);
    expect(await state.listGaps({ status: "open" })).toHaveLength(1);
    await expect(state.setGapStatus("gap-unknown", "open")).rejects.toThrow("Unknown gap");
  });

  it("keeps the fact and the research attempts of a gap, and clears them when it is reopened", async () => {
    const state = new FileStateStore({ dir });
    const gap = {
      store: "main",
      terms: ["bill", "owner"],
      concept: "billing",
      key: "billing#owner",
    };
    const { id } = await state.recordGap(gap, DAY);
    await state.setGapStatus(id, "in-progress", { attempts: 2 });
    expect(await state.listGaps()).toMatchObject([
      { key: "billing#owner", status: "in-progress", attempts: 2 },
    ]);
    // A status without attempts keeps them; a host is only kept with the status that sets it.
    await state.setGapStatus(id, "needs-allowlist", { host: "wiki.example.org" });
    expect((await state.listGaps({ status: "needs-allowlist" }))[0]).toMatchObject({
      attempts: 2,
      host: "wiki.example.org",
    });
    await state.setGapStatus(id, "needs-allowlist");
    expect((await state.listGaps())[0]?.host).toBe("wiki.example.org");
    await state.setGapStatus(id, "open");
    expect((await state.listGaps())[0]?.host).toBeUndefined();
    await state.setGapStatus(id, "abandoned", { attempts: 3 });
    const again = await state.recordGap(gap, DAY);
    expect(again.status).toBe("open");
    expect(again.attempts).toBeUndefined();
    expect(again.key).toBe("billing#owner");
  });

  it("stores and finds write-ledger entries", async () => {
    const state = new FileStateStore({ dir });
    const e = {
      store: "main",
      key: KEY,
      valueHash: "h1",
      status: "queued" as const,
      expires: "2026-11-13T00:00:00.000Z",
    };
    await state.putLedger(e);
    expect(await state.getLedger("main", KEY, "h1")).toEqual(e);
    expect(await state.getLedger("main", KEY, "h2")).toBeUndefined();
  });

  it("writes nothing when a record breaks the privacy rules", async () => {
    const state = new FileStateStore({ dir });
    await state.count({ deployment: { lookups: 1 } }, DAY);
    const before = await readFile(join(dir, "counters.json"), "utf8");
    await expect(
      state.count({ deployment: { lookups: 1 }, query: "who owns billing" } as never, DAY),
    ).rejects.toThrow(PrivacyError);
    await expect(state.count({ deployment: { lookups: 1 } }, "2026-11-12T10:30")).rejects.toThrow(
      PrivacyError,
    );
    await expect(
      state.recordGap({ store: "main", terms: ["alice@example.com"] }, DAY),
    ).rejects.toThrow(PrivacyError);
    await expect(
      state.putLedger({
        store: "main",
        key: KEY,
        valueHash: "h1",
        status: "queued",
        expires: "2026-11-13T00:00:00.000Z",
        email: "a@example.com",
      } as never),
    ).rejects.toThrow(PrivacyError);
    await expect(
      state.putVerdict("main", KEY, "r1", { ...entry(), prompt: "who owns billing" } as never),
    ).rejects.toThrow(PrivacyError);
    expect(await readFile(join(dir, "counters.json"), "utf8")).toBe(before);
    expect(await state.listGaps()).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["counters.json"]);
  });

  it("does not lose updates from concurrent callers in one process", async () => {
    const a = new FileStateStore({ dir });
    const b = new FileStateStore({ dir });
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        (i % 2 ? a : b).count({ deployment: { lookups: 1 } }, DAY),
      ),
    );
    await Promise.all(
      Array.from({ length: 20 }, () => a.recordGap({ store: "main", terms: ["x"] }, DAY)),
    );
    expect((await a.counters()).days[DAY]?.lookups).toBe(60);
    expect((await a.listGaps())[0]?.count).toBe(20);
    // No temporary or lock files are left behind.
    expect((await readdir(dir)).sort()).toEqual(["counters.json", "gaps.json"]);
  });

  it("queues callers in this process instead of letting them time out on the lock", async () => {
    // Each caller's lock timeout starts only when it is its turn, so even a 1 ms timeout holds.
    const state = new FileStateStore({ dir, lockTimeoutMs: 1 });
    await Promise.all(
      Array.from({ length: 30 }, () => state.count({ deployment: { lookups: 1 } }, DAY)),
    );
    expect((await state.counters()).days[DAY]?.lookups).toBe(30);
  });

  it("does not lose updates from another process", async () => {
    const child = join(import.meta.dirname, "child-count.ts");
    const state = new FileStateStore({ dir });
    const other = run(process.execPath, ["--conditions=@silica/source", child, dir, "40"]);
    await Promise.all(
      Array.from({ length: 40 }, () => state.count({ deployment: { lookups: 1 } }, DAY)),
    );
    await other;
    expect((await state.counters()).days[DAY]?.lookups).toBe(80);
  }, 30_000);

  it("treats an unreadable file as empty, reports it and keeps it aside", async () => {
    await writeFile(join(dir, "gaps.json"), "{ not json");
    await writeFile(join(dir, "counters.json"), '{"format": 99, "data": {}}');
    const state = new FileStateStore({ dir });
    expect(await state.listGaps()).toEqual([]);
    expect(state.problems()).toEqual([{ file: "gaps.json", message: "is not valid JSON" }]);
    await state.count({ deployment: { lookups: 1 } }, DAY);
    expect((await state.counters()).days[DAY]?.lookups).toBe(1);
    const files = await readdir(dir);
    const aside = files.find((f) => f.startsWith("counters.json.unreadable-"));
    expect(aside).toBeDefined();
    expect(await readFile(join(dir, aside as string), "utf8")).toBe('{"format": 99, "data": {}}');
    expect(state.problems().at(-1)).toMatchObject({
      file: "counters.json",
      movedTo: join(dir, aside as string),
    });
  });

  it("moves aside only the file that cannot be parsed, and reports each problem once", async () => {
    await writeFile(join(dir, "ledger.json"), "{ not json");
    const state = new FileStateStore({ dir });
    await state.count({ deployment: { lookups: 1 } }, DAY);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? state.count({ deployment: { lookups: 1 } }, DAY)
          : state.getLedger("main", KEY, "h"),
      ),
    );
    expect((await state.counters()).days[DAY]?.lookups).toBe(11);
    expect((await readdir(dir)).filter((f) => f.includes("unreadable"))).toEqual([]);
    expect(state.problems()).toEqual([{ file: "ledger.json", message: "is not valid JSON" }]);
  });

  it("does not overwrite a file it could not read", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, "counters.json"));
    const state = new FileStateStore({ dir });
    await expect(state.count({ deployment: { lookups: 1 } }, DAY)).rejects.toThrow(
      "could not be read",
    );
    expect((await readdir(dir)).sort()).toEqual(["counters.json"]);
  });

  it("ignores prototype keys in a state file", async () => {
    await writeFile(
      join(dir, "verdicts.json"),
      JSON.stringify({ format: 1, data: { main: { __proto__: { rev: "r1", entry: entry() } } } }),
    );
    const state = new FileStateStore({ dir });
    expect(await state.getVerdict("main", "constructor#x" as FactKey, "r1")).toBeUndefined();
    expect(await state.getVerdict("toString", KEY, "r1")).toBeUndefined();
  });

  it("never removes a lock that another holder has taken over", async () => {
    const { withLock } = await import("../src/lock.ts");
    const lock = join(dir, "state.lock");
    await withLock(lock, { timeoutMs: 1000, staleMs: 30_000 }, async () => {
      await writeFile(lock, "99999 other-holder");
    });
    expect(await readFile(lock, "utf8")).toBe("99999 other-holder");
  });

  it("gives up in time when a stale lock cannot be removed", async () => {
    const { chmod } = await import("node:fs/promises");
    const lock = join(dir, "state.lock");
    await writeFile(lock, "12345 crashed");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await chmod(dir, 0o500);
    try {
      const { withLock } = await import("../src/lock.ts");
      await expect(
        withLock(lock, { timeoutMs: 200, staleMs: 30_000 }, async () => undefined),
      ).rejects.toThrow(StateLockError);
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it("removes a stale lock and gives up on a live one", async () => {
    const lock = join(dir, "state.lock");
    await writeFile(lock, "12345\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await new FileStateStore({ dir }).count({ deployment: { lookups: 1 } }, DAY);
    await writeFile(lock, "12345\n");
    const impatient = new FileStateStore({ dir, lockTimeoutMs: 100 });
    await expect(impatient.count({ deployment: { lookups: 1 } }, DAY)).rejects.toThrow(
      StateLockError,
    );
  });

  it("writes files only readable by the owner, in a versioned envelope", async () => {
    const state = new FileStateStore({ dir });
    await state.count({ deployment: { lookups: 1 } }, DAY);
    expect(await json("counters.json")).toMatchObject({ format: 1, data: { days: {} } });
    const { stat } = await import("node:fs/promises");
    expect((await stat(join(dir, "counters.json"))).mode & 0o077).toBe(0);
  });
});
