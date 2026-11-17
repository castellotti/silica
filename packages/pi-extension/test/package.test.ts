// The package as Pi installs it: the manifest, the bundle it names, and the bundle running in a
// session.

import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bundle, HOST_PACKAGES } from "../scripts/build.ts";
import { start } from "./harness.ts";

const PACKAGE_DIR = join(import.meta.dirname, "..");

let outer: string;
let built: string;

beforeAll(async () => {
  outer = await mkdtemp(join(tmpdir(), "silica-pi-bundle-"));
  built = await bundle(join(outer, "extension.mjs"));
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(outer, { recursive: true, force: true });
});

describe("the manifest", () => {
  it("declares the extension and the skill, and the host's packages as peers", async () => {
    const pkg = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8"));
    expect(pkg.keywords).toContain("pi-package");
    expect(pkg.pi).toEqual({ extensions: ["./dist/extension.mjs"], skills: ["./skills"] });
    await access(join(PACKAGE_DIR, "skills", "silica", "SKILL.md"));
    for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "typebox"]) {
      expect(pkg.peerDependencies[name]).toBe("*");
    }
    // What the host provides is never a dependency of the package, and installing it runs nothing.
    expect(pkg.dependencies).toBeUndefined();
    expect(
      Object.keys(pkg.scripts ?? {}).filter((s) => /^(pre|post)?install$|^prepare$/.test(s)),
    ).toEqual([]);
  });

  it("gives the skill the fields Pi needs", async () => {
    const text = await readFile(join(PACKAGE_DIR, "skills", "silica", "SKILL.md"), "utf8");
    expect(text).toMatch(/^---\nname: silica\ndescription: .{40,}\n---\n/);
  });
});

describe("the bundle", () => {
  it("leaves the host's packages to the host, and carries everything else", async () => {
    const text = await readFile(built, "utf8");
    for (const name of HOST_PACKAGES) {
      // No copy of a host package is inside; an import of it is left as it is.
      expect(text).not.toContain(`// ../../node_modules/${name}/`);
    }
    expect(text).toMatch(/from "@earendil-works\/pi-coding-agent"/);
    expect(text).not.toMatch(/from "@castellotti\//);
    // One file, so installing the package needs nothing beyond the host.
    expect(text).toContain("silica_lookup");
  });

  it("runs in a Pi session and answers a tool call", async () => {
    // The built extension reads Pi's agent directory the way Pi does: from the environment.
    const h = await start([["silica_lookup", { query: "service-a port" }]], {
      extensionPath: built,
      env: true,
    });
    await h.session.prompt("What port does service-a use?");
    const [lookup] = h.results();
    expect(lookup?.isError).toBe(false);
    expect(JSON.parse(lookup?.text ?? "{}").facts[0]).toMatchObject({
      key: "services/service-a#port",
      verdict: { verified: true },
    });
  });
});
