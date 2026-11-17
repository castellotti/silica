import { IssueList } from "@castellotti/store-okf";
import { describe, expect, it } from "vitest";
import { parseSidecar, refsOf, renderSidecar, SIDECAR_FILE } from "../src/sidecar.ts";

function parse(text: string | undefined) {
  const issues = new IssueList();
  const sidecar = parseSidecar(text, issues);
  return { sidecar, issues: issues.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ""}`) };
}

describe("parseSidecar", () => {
  it("is empty when there is no file", () => {
    expect(parse(undefined)).toEqual({ sidecar: { v: 1, notes: {} }, issues: [] });
  });

  it("reports text that is not JSON, and serves nothing", () => {
    const { sidecar, issues } = parse("{ not json");
    expect(sidecar.notes).toEqual({});
    expect(issues).toEqual(["error sidecar "]);
  });

  it("reports a wrong version, a wrong notes type and a note entry that is not an object", () => {
    expect(parse('{"v":2,"notes":{}}').issues).toEqual(["error sidecar v"]);
    expect(parse('{"v":1,"notes":[]}').issues).toEqual(["error sidecar notes"]);
    const { sidecar, issues } = parse('{"v":1,"notes":{"a":1,"b":{}}}');
    expect(Object.keys(sidecar.notes)).toEqual(["b"]);
    expect(issues).toEqual(["error sidecar notes.a"]);
  });

  it("reads refs that have an id and a resource, and warns about the others", () => {
    const issues = new IssueList();
    const refs = refsOf(
      {
        refs: [
          { id: "a", resource: "r", title: "T" },
          { id: "a", resource: "again" },
          { id: "b" },
          "x",
        ],
      } as never,
      "n",
      issues,
    );
    expect([...refs.values()]).toEqual([{ id: "a", resource: "r", title: "T" }]);
    expect(issues.issues.map((i) => i.path)).toEqual([
      "notes.n.refs[1]",
      "notes.n.refs[2]",
      "notes.n.refs[3]",
    ]);
  });
});

describe("renderSidecar", () => {
  it("sorts notes, orders the managed keys, keeps unknown keys and ends with a newline", () => {
    const text = renderSidecar({
      v: 1,
      notes: {
        "b/note": { verified: { by: "p", at: "x" }, facts: [], extra: { keep: true } },
        "a/note": { facts: [{ id: "f" }], sources: { s: {} } },
      },
    });
    expect(Object.keys(JSON.parse(text).notes)).toEqual(["a/note", "b/note"]);
    expect(Object.keys(JSON.parse(text).notes["a/note"])).toEqual(["sources", "facts"]);
    expect(Object.keys(JSON.parse(text).notes["b/note"])).toEqual(["facts", "verified", "extra"]);
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("round-trips what it renders", () => {
    const first = renderSidecar({
      v: 1,
      notes: { n: { facts: [{ id: "f", at: { body: true } }] } },
    });
    expect(renderSidecar(parse(first).sidecar)).toBe(first);
  });

  it("is named under .silica", () => {
    expect(SIDECAR_FILE).toBe(".silica/facts.json");
  });
});
