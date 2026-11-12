import type { Validation } from "@silica/core";
import { expect } from "vitest";

/** An invalid value must fail with an error at exactly `path` whose message contains `text`. */
export function expectError(result: Validation<unknown>, path: string, text: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toContainEqual({ path, message: expect.stringContaining(text) });
}

/** Joins lines into a markdown document. */
export const md = (...lines: string[]): string => lines.join("\n");
