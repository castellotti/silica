import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FIXTURE = join(import.meta.dirname, "..", "..", "..", "fixtures", "store-okf");

/**
 * A copy of the fixture store in a new temporary directory, with the attestation's expiry moved far
 * out so the tests do not depend on today's date. Returns the temporary root and the store.
 */
export async function fixtureCopy(prefix: string): Promise<{ root: string; store: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const store = join(root, "store");
  await cp(FIXTURE, store, { recursive: true });
  await replace(
    join(store, "services/service-b.md"),
    "2027-11-01T10:00:00Z",
    "2099-01-01T00:00:00Z",
  );
  return { root, store };
}

export async function replace(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8");
  if (!text.includes(from)) throw new Error(`${from} not in ${path}`);
  await writeFile(path, text.replace(from, to));
}
