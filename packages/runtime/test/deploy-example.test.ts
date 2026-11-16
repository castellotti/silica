import { join } from "node:path";
import { expect, it } from "vitest";
import { loadDeploymentConfig } from "../src/config.ts";

it("the example deployment configuration in deploy/ is valid", async () => {
  const path = join(import.meta.dirname, "../../../deploy/silica.config.example.yaml");
  const { config } = await loadDeploymentConfig(path, {
    SILICA_TOKEN_TEAM_A: "an-example-token-0123456789",
  });
  expect(config.stores.map((s) => s.id)).toEqual(["main"]);
  expect(config.egress?.allow).toHaveLength(2);
});
