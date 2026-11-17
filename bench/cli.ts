// `npm run bench`: scores the benchmark and writes bench/RESULTS.md (or prints it with --print).

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { report, scoreAll } from "./run.ts";

const text = report(await scoreAll());
if (process.argv.includes("--print")) {
  process.stdout.write(text);
} else {
  await writeFile(join(import.meta.dirname, "RESULTS.md"), text);
  process.stdout.write(
    `${text.split("\n").slice(0, 6).join("\n")}\n(written to bench/RESULTS.md)\n`,
  );
}
