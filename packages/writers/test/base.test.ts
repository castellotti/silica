import { describe, expect, it } from "vitest";
import { onBase } from "../src/base.ts";

describe("onBase", () => {
  it("writes the edit over the file it was made on", () => {
    expect(onBase("a\n", "a\n", "b\n")).toBe("b\n");
    expect(onBase("a\n", "c\n", "b\n")).toBeUndefined();
  });

  it("writes a new file only where there was none", () => {
    expect(onBase(null, null, "b\n")).toBe("b\n");
    expect(onBase("a\n", null, "b\n")).toBeUndefined();
    expect(onBase(null, "a\n", "b\n")).toBeUndefined();
  });

  it("keeps a byte order mark that the reader dropped", () => {
    expect(onBase("\uFEFFa\n", "a\n", "b\n")).toBe("\uFEFFb\n");
    expect(onBase("\uFEFFa\n", "\uFEFFa\n", "\uFEFFb\n")).toBe("\uFEFFb\n");
    expect(onBase("\uFEFFa\n", "c\n", "b\n")).toBeUndefined();
  });
});
