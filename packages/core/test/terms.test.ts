import {
  checkTerms,
  extractTerms,
  MAX_TERM_INPUT,
  MAX_TERM_LENGTH,
  MAX_TERMS,
  type TermKind,
} from "@silica/core";
import { describe, expect, it } from "vitest";

const kinds = (value: string) => extractTerms(value).map((t) => [t.kind, t.text, t.caseSensitive]);

describe("extractTerms", () => {
  it.each<[string, string, [TermKind, string, boolean][]]>([
    ["inline code", "Run `npm start` now", [["code", "npm start", true]]],
    [
      "URL, trailing punctuation dropped",
      "See https://example.com/a?b=1.",
      [["url", "https://example.com/a?b=1", true]],
    ],
    ["absolute path", "Edit /etc/service-a/app.conf", [["path", "/etc/service-a/app.conf", true]]],
    ["relative path", "Run ./bin/start", [["path", "./bin/start", true]]],
    ["home path", "In ~/.config/x", [["path", "~/.config/x", true]]],
    ["path with extension", "Edit config/app.yaml", [["path", "config/app.yaml", true]]],
    ["deep path", "In src/core/x", [["path", "src/core/x", true]]],
    ["hostname", "Reach docs.example.com", [["hostname", "docs.example.com", false]]],
    ["file name, not a hostname", "Open README.md", [["identifier", "README.md", true]]],
    ["version", "Needs 22.19.0", [["version", "22.19.0", true]]],
    ["v-version with pre-release", "Use v1.2.3-beta.1", [["version", "v1.2.3-beta.1", true]]],
    ["quantity", "Allow 512 MB", [["quantity", "512 MB", false]]],
    ["quantity without a space", "Wait 30s", [["quantity", "30s", false]]],
    ["percentage", "At 50%", [["quantity", "50%", false]]],
    ["decimal quantity", "Use 1.5 GiB", [["quantity", "1.5 GiB", false]]],
    ["number", "Port 8787", [["number", "8787", false]]],
    ["date", "On 2026-11-11", [["number", "2026-11-11", false]]],
    ["snake case", "Set MY_ENV_VAR", [["identifier", "MY_ENV_VAR", true]]],
    ["camel case", "Set maxRetries", [["identifier", "maxRetries", true]]],
    ["mixed case brand", "On GitHub", [["identifier", "GitHub", true]]],
    [
      "dotted name without a known top-level domain",
      "Call os.path",
      [["identifier", "os.path", true]],
    ],
    [
      "host name with a country code",
      "Reach example.co.uk",
      [["hostname", "example.co.uk", false]],
    ],
    ["range with a unit", "Takes 10-20 ms", [["quantity", "10-20 ms", false]]],
    ["range with an en dash", "Use 2–4 GiB", [["quantity", "2–4 GiB", false]]],
    ["range with 'to'", "Wait 5 to 10 minutes", [["quantity", "5 to 10 minutes", false]]],
    ["number range", "Ports 8000-8100", [["number", "8000-8100", false]]],
    ["hyphenated", "Start service-a", [["identifier", "service-a", false]]],
    ["capitalised name", "Use Google Cloud Run", [["name", "Google Cloud Run", false]]],
    [
      "name after a sentence word",
      "The Open Knowledge Format",
      [["name", "Open Knowledge Format", false]],
    ],
  ])("%s", (_name, value, expected) => {
    expect(kinds(value)).toEqual(expected);
  });

  it.each([
    ["plain words", "run the service locally"],
    ["a single digit", "step 1 of 3"],
    ["a capitalised sentence start", "Install it first."],
    ["an abbreviation", "use a flag, e.g. this one, i.e. that"],
    ["and/or", "one and/or two"],
    ["a fraction", "half is 1/2"],
    ["an all-caps word", "the API and CLI"],
    ["a single capitalised word after a stop word", "The Service"],
  ])("finds no terms in %s", (_name, value) => {
    expect(extractTerms(value)).toEqual([]);
  });

  it("claims text once: a URL's host and path are not separate terms", () => {
    expect(kinds("https://docs.example.com/v1.2/app.yaml")).toEqual([
      ["url", "https://docs.example.com/v1.2/app.yaml", true],
    ]);
  });

  it("returns terms in order of appearance, without repeats", () => {
    expect(extractTerms("8787 then `x` then 8787 and Docs.Example.com, docs.example.com")).toEqual([
      { kind: "number", text: "8787", caseSensitive: false },
      { kind: "code", text: "x", caseSensitive: true },
      { kind: "hostname", text: "Docs.Example.com", caseSensitive: false },
    ]);
  });

  it("caps the number of terms", () => {
    const value = Array.from({ length: MAX_TERMS + 50 }, (_, i) => `${i + 100}`).join(" ");
    expect(extractTerms(value)).toHaveLength(MAX_TERMS);
  });

  it("drops terms longer than the cap", () => {
    expect(extractTerms(`\`${"x".repeat(MAX_TERM_LENGTH + 1)}\``)).toEqual([]);
    expect(extractTerms(`see https://example.com/${"a".repeat(MAX_TERM_LENGTH)}`)).toEqual([]);
  });

  it("stays fast on long runs without whitespace", () => {
    const started = performance.now();
    for (const unit of ["a-", "a.", "a/", "1.", "aB_", "1-", "1 to ", "1 - ", "1–"])
      extractTerms(unit.repeat(32 * 1024));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("checkTerms", () => {
  it("finds every term in a source that states the same thing", () => {
    const value = "Run `npm start` on port 8787 with 512 MB (Node.js 22.19.0).";
    const source =
      "Start with:\n\n    npm start\n\nIt listens on 8787, needs 512MB and Node.js 22.19.0.";
    expect(checkTerms(value, source)).toMatchObject({ missing: [] });
  });

  it("matches code-like terms case-sensitively and other terms without case", () => {
    const value = "Set `NODE_ENV` and reach docs.example.com with service-a";
    expect(checkTerms(value, "set node_env; DOCS.EXAMPLE.COM; Service-A").missing).toEqual([
      "NODE_ENV",
    ]);
  });

  it("matches whole tokens only", () => {
    const value = "Port 8787, version 1.2, host example.com, file app.yaml, id service-a";
    const source =
      "Port 87870, version 1.2.3, host x.example.com.au, file app.yaml.bak, id my-service-a";
    expect(checkTerms(value, source).missing).toEqual([
      "8787",
      "1.2",
      "example.com",
      "app.yaml",
      "service-a",
    ]);
  });

  it("allows terms at punctuation and line boundaries", () => {
    const value = "Port 8787 and `npm start`";
    expect(checkTerms(value, "(8787)\n`npm start`.").missing).toEqual([]);
    expect(checkTerms(value, "localhost:8787 — npm start").missing).toEqual([]);
  });

  it("treats any run of whitespace in a term as any whitespace", () => {
    expect(checkTerms("Use `docker compose up`", "docker\n  compose   up").missing).toEqual([]);
  });

  it("reports no terms when there is nothing checkable", () => {
    expect(checkTerms("run it locally", "anything")).toEqual({
      terms: [],
      found: [],
      missing: [],
      truncated: false,
    });
  });

  it("treats terms with regex metacharacters literally", () => {
    expect(checkTerms("Run `a.*b (c)`", "a.*b (c)").missing).toEqual([]);
    expect(checkTerms("Run `a.*b (c)`", "aXXb (c)").missing).toEqual(["a.*b (c)"]);
  });

  it.each([
    ["a name around a claimed number", "Requires Node 18 LTS"],
    ["a name around a reference", "See RFC 6901 Section 4"],
    ["a name around code", "Microsoft `foo` Windows"],
    ["an approximate quantity", "latency is ~5 ms"],
    ["a negative quantity", "keep it at -5 °C"],
    ["a grouped number", "costs 1,000 dollars"],
    ["a price", "costs $1,500"],
    ["a timestamp", "ran at 2024-01-15T10:00Z"],
  ])("passes %s against the same text", (_name, value) => {
    expect(checkTerms(value, value).missing).toEqual([]);
  });

  it("does not invent names across claimed text", () => {
    const names = extractTerms("Requires Node 18 LTS; Microsoft `foo` Windows")
      .filter((t) => t.kind === "name")
      .map((t) => t.text);
    expect(names).toEqual(["Requires Node"]);
  });

  it("keeps grouped numbers, timestamps and times whole", () => {
    expect(kinds("1,000 and $1,500 at 2024-01-15T10:00:30+02:00 or 09:30")).toEqual([
      ["number", "1,000", false],
      ["number", "1,500", false],
      ["number", "2024-01-15T10:00:30+02:00", false],
      ["number", "09:30", false],
    ]);
  });

  it("matches grouped numbers with or without separators, but not as part of a larger one", () => {
    expect(checkTerms("costs 1,000", "costs 1000").missing).toEqual([]);
    expect(checkTerms("costs 21000", "costs 21,000").missing).toEqual([]);
    expect(checkTerms("costs 1,000", "costs 21,000").missing).toEqual(["1,000"]);
    expect(checkTerms("costs 1,000", "costs 1,000,000").missing).toEqual(["1,000"]);
    expect(checkTerms("ports 8787", "ports 8787,9090").missing).toEqual([]);
  });

  it("matches ranges in any spelling, and notices a changed end", () => {
    expect(checkTerms("takes 10-20 ms", "takes 10 to 20ms").missing).toEqual([]);
    expect(checkTerms("takes 10 to 20 ms", "takes 10–20 ms").missing).toEqual([]);
    expect(checkTerms("takes 10-20 ms", "takes 10-30 ms").missing).toEqual(["10-20 ms"]);
    expect(checkTerms("ports 8000-8100", "ports 8000-8200").missing).toEqual(["8000-8100"]);
    expect(checkTerms("ports 8000-8100", "ports 18000-8100").missing).toEqual(["8000-8100"]);
  });

  it("keeps dates whole rather than reading them as ranges", () => {
    expect(kinds("On 2026-11-11")).toEqual([["number", "2026-11-11", false]]);
  });

  it("matches dotted identifiers case-sensitively", () => {
    expect(checkTerms("Call os.path", "call OS.PATH").missing).toEqual(["os.path"]);
  });

  it("notices a changed timestamp and a changed sign", () => {
    expect(checkTerms("at 2024-01-15T10:00", "at 2024-01-15T11:00").missing).toEqual([
      "2024-01-15T10:00",
    ]);
    expect(checkTerms("at ~5 ms", "at -5 ms").missing).toEqual(["5 ms"]);
    expect(checkTerms("at -5 ms", "at 5 ms").missing).toEqual(["-5 ms"]);
  });

  it("flags values it could not fully examine", () => {
    const longRun = "x".repeat(MAX_TERM_LENGTH + 1);
    expect(checkTerms(longRun, longRun)).toEqual({
      terms: [],
      found: [],
      missing: [],
      truncated: true,
    });
    const longCode = `\`${"ab ".repeat(MAX_TERM_LENGTH)}\``; // long term made of short runs
    expect(checkTerms(longCode, longCode).truncated).toBe(true);
    const many = Array.from({ length: MAX_TERMS + 1 }, (_, i) => `${i + 100}`).join(" ");
    expect(checkTerms(many, many).truncated).toBe(true);
    expect(checkTerms("x ".repeat(MAX_TERM_INPUT), "").truncated).toBe(true);
    expect(checkTerms("port 8787", "port 8787").truncated).toBe(false);
  });
});
