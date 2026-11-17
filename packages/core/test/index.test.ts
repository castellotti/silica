import { PACKAGE_NAME } from "@castellotti/core";
import { describe, expect, it } from "vitest";

describe("@castellotti/core", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@castellotti/core");
  });

  it("resolves to TypeScript sources, not build output", () => {
    expect(import.meta.resolve("@castellotti/core")).toMatch(/\/packages\/core\/src\/index\.ts$/);
  });
});
