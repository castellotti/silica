import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SERVER_VERSION } from "../src/index.ts";

it("reports the version of its package", async () => {
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"));
  expect(SERVER_VERSION).toBe(pkg.version);
});
