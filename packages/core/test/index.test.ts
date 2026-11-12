import { PACKAGE_NAME } from "@silica/core";
import { describe, expect, it } from "vitest";

describe("@silica/core", () => {
  it("resolves through its package name from source", () => {
    expect(PACKAGE_NAME).toBe("@silica/core");
  });
});
