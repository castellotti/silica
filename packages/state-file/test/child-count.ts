// Run as a separate process by the tests: counts `n` lookups into the state directory `dir`.
import { FileStateStore } from "../src/index.ts";

const [dir, n] = process.argv.slice(2);
const state = new FileStateStore({ dir: dir as string });
await Promise.all(
  Array.from({ length: Number(n) }, () =>
    state.count({ deployment: { lookups: 1 } }, "2026-11-12"),
  ),
);
