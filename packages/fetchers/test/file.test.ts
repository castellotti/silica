import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowRule, FetchCtx } from "@castellotti/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileFetcher } from "../src/file.ts";
import { removeDir } from "./servers.ts";

const ctx = (ms = 10_000): FetchCtx => ({ deadline: { expiresAt: Date.now() + ms } });
const ALLOW: AllowRule[] = [{ kind: "file", path: "snapshots" }];

let base: string;
let outside: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "silica-file-"));
  outside = await mkdtemp(join(tmpdir(), "silica-outside-"));
  await mkdir(join(base, "snapshots", "service-a"), { recursive: true });
  await mkdir(join(base, "other"), { recursive: true });
  await writeFile(join(base, "snapshots", "service-a", "README.md"), "# Service A\n\nport 8080\n");
  await writeFile(join(base, "snapshots", "config.json"), '{"port": 8080}');
  await writeFile(join(base, "snapshots", "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await writeFile(join(base, "snapshots", "binary.txt"), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(join(base, "other", "secret.md"), "secret\n");
  await writeFile(join(base, "snapshots", "notes.txt"), "# Notes\n");
  await symlink(join(base, "snapshots", "notes.txt"), join(base, "snapshots", "notes.md"));
  await writeFile(join(outside, "secret.md"), "outside secret\n");
  // Links inside the root: one to a file inside it, two leading out of it.
  await symlink(
    join(base, "snapshots", "config.json"),
    join(base, "snapshots", "inside-link.json"),
  );
  await symlink(join(outside, "secret.md"), join(base, "snapshots", "escape.md"));
  await symlink(join(base, "other"), join(base, "snapshots", "escape-dir"));
});

afterAll(async () => {
  await removeDir(base);
  await removeDir(outside);
});

const fetcher = (options: Partial<ConstructorParameters<typeof FileFetcher>[0]> = {}) =>
  new FileFetcher({ base, allow: ALLOW, ...options });

describe("FileFetcher list", () => {
  it("lists regular files under a directory, sorted, without following links", async () => {
    const listed = await fetcher().list?.({ kind: "file", path: "snapshots" }, ctx());
    expect(listed).toMatchObject({ ok: true, truncated: false });
    const paths = listed && "paths" in listed ? listed.paths : [];
    expect(paths).toEqual(
      ["binary.txt", "config.json", "latin1.txt", "notes.txt", "service-a/README.md"].sort(),
    );
    expect(paths).not.toContain("escape.md");
    expect(paths).not.toContain("escape-dir/secret.md");
  });

  it("refuses a directory outside the allowed roots", async () => {
    expect(await fetcher().list?.({ kind: "file", path: "other" }, ctx())).toMatchObject({
      ok: false,
      reason: "not-allowed",
    });
    expect(await fetcher().list?.({ kind: "file", path: "snapshots/none" }, ctx())).toMatchObject({
      ok: false,
      reason: "not-found",
    });
  });
});

describe("FileFetcher", () => {
  it("reads an allowed file, with a content hash as its revision", async () => {
    const result = await fetcher().fetch(
      { kind: "file", path: "snapshots/service-a/README.md" },
      ctx(),
    );
    const hash = createHash("sha256").update("# Service A\n\nport 8080\n").digest("hex");
    expect(result).toEqual({
      ok: true,
      rev: `sha256:${hash}`,
      text: "# Service A\n\nport 8080\n",
      mediaType: "text/markdown",
    });
    const probed = await fetcher().probe(
      { kind: "file", path: "snapshots/service-a/README.md" },
      ctx(),
    );
    expect(probed).toEqual({ ok: true, rev: `sha256:${hash}` });
  });

  it("names the media type from the extension", async () => {
    const result = await fetcher().fetch({ kind: "file", path: "snapshots/config.json" }, ctx());
    expect(result).toMatchObject({ ok: true, mediaType: "application/json" });
  });

  it("refuses a path that no rule allows, before touching the file system", async () => {
    const result = await fetcher({ base: "/nonexistent-silica-base" }).fetch(
      { kind: "file", path: "other/secret.md" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });

  it("refuses a path the deployment egress list does not allow", async () => {
    const result = await fetcher({ egress: [{ kind: "file", path: "snapshots/service-a" }] }).fetch(
      { kind: "file", path: "snapshots/config.json" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });

  it("names the media type from the path in the recipe, not the link target", async () => {
    const result = await fetcher().fetch({ kind: "file", path: "snapshots/notes.md" }, ctx());
    expect(result).toMatchObject({ ok: true, text: "# Notes\n", mediaType: "text/markdown" });
  });

  it("follows a link that stays inside the root", async () => {
    const result = await fetcher().fetch(
      { kind: "file", path: "snapshots/inside-link.json" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: true, text: '{"port": 8080}' });
  });

  it("refuses a link to a file outside every root", async () => {
    const result = await fetcher().fetch({ kind: "file", path: "snapshots/escape.md" }, ctx());
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });

  it("refuses a path through a linked directory that leads outside the root", async () => {
    const result = await fetcher().fetch(
      { kind: "file", path: "snapshots/escape-dir/secret.md" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });

  it("reads a link target outside the root when another rule allows it", async () => {
    const result = await fetcher({ allow: [...ALLOW, { kind: "file", path: "other" }] }).fetch(
      { kind: "file", path: "snapshots/escape-dir/secret.md" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: true, text: "secret\n" });
  });

  it("reports a missing file and a directory as not found", async () => {
    expect(
      await fetcher().fetch({ kind: "file", path: "snapshots/missing.md" }, ctx()),
    ).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(
      await fetcher().fetch({ kind: "file", path: "snapshots/service-a" }, ctx()),
    ).toMatchObject({
      ok: false,
      reason: "not-found",
    });
  });

  it("refuses a file over the size limit", async () => {
    const result = await fetcher({ maxBytes: 10 }).fetch(
      { kind: "file", path: "snapshots/service-a/README.md" },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false, reason: "too-large" });
    const exact = await fetcher({ maxBytes: 14 }).fetch(
      { kind: "file", path: "snapshots/config.json" },
      ctx(),
    );
    expect(exact).toMatchObject({ ok: true });
  });

  it("refuses bytes that are not UTF-8 text", async () => {
    for (const path of ["snapshots/latin1.txt", "snapshots/binary.txt"]) {
      expect(await fetcher().fetch({ kind: "file", path }, ctx())).toMatchObject({
        ok: false,
        reason: "unsupported-media-type",
      });
    }
  });

  it("does not hang on a named pipe", async () => {
    const fifo = join(base, "snapshots", "pipe.md");
    execFileSync("mkfifo", [fifo]);
    const result = await fetcher().fetch({ kind: "file", path: "snapshots/pipe.md" }, ctx());
    expect(result).toMatchObject({ ok: false, reason: "not-found" });
  });

  it("reports a passed deadline without reading", async () => {
    const result = await fetcher().fetch({ kind: "file", path: "snapshots/config.json" }, ctx(-1));
    expect(result).toMatchObject({ ok: false, reason: "deadline" });
  });

  it("refuses a recipe of another kind", async () => {
    const result = await fetcher().fetch({ kind: "http", url: "https://docs.example.com/" }, ctx());
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });
});
