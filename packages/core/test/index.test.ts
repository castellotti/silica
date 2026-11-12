import { PACKAGE_NAME } from "@silica/core";
import { describe, expect, it } from "vitest";

describe("@silica/core", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@silica/core");
  });

  it("resolves to TypeScript sources, not build output", () => {
    expect(import.meta.resolve("@silica/core")).toMatch(/\/packages\/core\/src\/index\.ts$/);
  });
});
