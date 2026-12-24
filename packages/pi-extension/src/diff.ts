// What a person is shown before Silica writes to their store: which branch, and what changes in
// each file, as a short diff.

import type { WriteRequest } from "@castellotti/core";

const CONTEXT_LINES = 2;
const MAX_FILE_LINES = 60;
const MAX_TOTAL_CHARS = 8000;
/** Files longer than this (in lines, both sides multiplied) are compared by their ends only. */
const MAX_CELLS = 4_000_000;

type Op = { kind: " " | "-" | "+"; line: string };

/** The lines both sides share, in order, found by the longest common subsequence. */
function operations(before: string[], after: string[]): Op[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  const ops: Op[] = before.slice(0, head).map((line) => ({ kind: " ", line }));
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) {
    ops.push(
      ...a.map((line): Op => ({ kind: "-", line })),
      ...b.map((line): Op => ({ kind: "+", line })),
    );
  } else {
    // lcs[i][j]: the length of the longest common run of a[i..] and b[j..].
    const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    const at = (i: number, j: number) => lcs[i]?.[j] ?? 0;
    for (let i = a.length - 1; i >= 0; i--) {
      const row = lcs[i] as Uint32Array;
      for (let j = b.length - 1; j >= 0; j--) {
        row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        ops.push({ kind: " ", line: a[i] as string });
        i++;
        j++;
      } else if (i < a.length && (j === b.length || at(i + 1, j) >= at(i, j + 1))) {
        ops.push({ kind: "-", line: a[i] as string });
        i++;
      } else {
        ops.push({ kind: "+", line: b[j] as string });
        j++;
      }
    }
  }
  ops.push(...after.slice(after.length - tail).map((line): Op => ({ kind: " ", line })));
  return ops;
}

/** The changes between two texts with a little around each, as `-`/`+` lines. */
export function diffLines(previous: string | null, next: string): string[] {
  const ops = operations(previous === null ? [] : previous.split("\n"), next.split("\n"));
  const keep = new Set<number>();
  ops.forEach((op, i) => {
    if (op.kind === " ") return;
    for (let k = i - CONTEXT_LINES; k <= i + CONTEXT_LINES; k++) keep.add(k);
  });
  const lines: string[] = [];
  let last = -1;
  ops.forEach((op, i) => {
    if (!keep.has(i)) return;
    if (last >= 0 && i > last + 1) lines.push("  …");
    lines.push(`${op.kind} ${op.line}`);
    last = i;
  });
  return lines.length > MAX_FILE_LINES
    ? [...lines.slice(0, MAX_FILE_LINES), `… (${lines.length - MAX_FILE_LINES} more lines)`]
    : lines;
}

/** The text of the confirmation: the change's title, where it goes, and what it does to each file. */
export function describeChange(req: WriteRequest): string {
  const head = [
    req.title,
    req.repo !== undefined
      ? `Repository: ${req.repo}, branch: ${req.branch} (from the store ${req.store})`
      : `Store: ${req.store}, branch: ${req.branch}`,
  ];
  const shown: string[] = [];
  let used = head.join("\n").length;
  let omitted = 0;
  let trimmed = false;
  for (const edit of req.edits) {
    const kind = edit.previous === null ? "new file" : "changed";
    const lines = diffLines(edit.previous, edit.next);
    if (lines.some((l) => l.startsWith("… ("))) trimmed = true;
    const block = ["", `${edit.path} (${kind})`, ...lines].join("\n");
    // A file whose diff does not fit is named, never half-shown: the person is told what is missing.
    if (used + block.length > MAX_TOTAL_CHARS) {
      omitted++;
      shown.push(`\n${edit.path} (${kind}, not shown)`);
      continue;
    }
    used += block.length;
    shown.push(block);
  }
  const warning =
    omitted > 0 || trimmed
      ? [
          `NOT SHOWN IN FULL: ${omitted} file(s) left out${trimmed ? " and long diffs cut" : ""}. ` +
            "Decline if you cannot judge the change from this.",
        ]
      : [];
  return [...head, ...warning, ...shown].join("\n");
}
