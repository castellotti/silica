// Removes build output from every workspace package (dist/ and TypeScript build info).
import { globSync, rmSync } from "node:fs";

for (const path of globSync(["packages/*/dist", "packages/*/*.tsbuildinfo"])) {
  rmSync(path, { recursive: true, force: true });
}
