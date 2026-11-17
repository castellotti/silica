// Adversarial probes for extraction and the term check. Each mutates a source the way real drift
// does; the result must change. Known misses are recorded with their expected (wrong) outcome so
// the limitation stays visible: if one starts passing, update the probe.
import { checkTerms, type Extract, extract, normalise, stripFootnotes } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { md } from "../helpers.ts";

const options = { allowRegex: true };

const source = md(
  "# service-a",
  "",
  "## Running locally",
  "",
  "Requires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.",
  "",
  "```sh",
  "npm install",
  "```",
  "",
  "```sh",
  "PORT=8787 npm start",
  "```",
  "",
  "## Deploy",
  "",
  "Push to main; the pipeline deploys to deploy.example.com.",
);

function value(spec: Extract, text: string): string | undefined {
  const result = extract(spec, text, options);
  return result.ok ? normalise(result.value) : undefined;
}

describe("extraction notices drift", () => {
  const section: Extract = { kind: "md-section", heading: "Running locally" };
  const block: Extract = { kind: "md-codeblock", heading: "Running locally", index: 1 };

  it("changed number", () => {
    const changed = source.replace("port 8787", "port 9090");
    expect(value(section, changed)).not.toBe(value(section, source));
  });

  it("removed section", () => {
    const removed = source.replace("## Running locally", "## Local development");
    expect(extract(section, removed, options)).toMatchObject({ ok: false, code: "not-found" });
  });

  it("swapped code blocks", () => {
    const swapped = source
      .replace("npm install", "@@")
      .replace("PORT=8787 npm start", "npm install")
      .replace("@@", "PORT=8787 npm start");
    expect(value(block, swapped)).toBe("npm install");
  });

  it("text moved to another section", () => {
    const moved = source
      .replace("Requires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.\n\n", "")
      .replace(
        "## Deploy\n",
        "## Deploy\n\nRequires Node.js 22.19.0. Listens on port 8787 with a 30s timeout.\n",
      );
    expect(value(section, moved)).not.toBe(value(section, source));
  });

  it("text moved out from between anchors", () => {
    const spec: Extract = { kind: "text-between", start: "## Deploy", end: "deploy.example.com" };
    const moved = `${source.replace("Push to main; the pipeline deploys to ", "")}\nPush to main.`;
    expect(value(spec, moved)).not.toBe(value(spec, source));
  });

  it("changed JSON value", () => {
    const spec: Extract = { kind: "json-pointer", pointer: "/engines/node" };
    const before = JSON.stringify({ engines: { node: ">=22" } });
    const after = JSON.stringify({ engines: { node: ">=24" } });
    expect(value(spec, after)).not.toBe(value(spec, before));
  });

  it("a footnote added in the store does not hide a changed value", () => {
    const fact = "Listens on port 8787.[^readme]\n\n[^readme]: service-a README";
    expect(normalise(stripFootnotes(fact))).toBe("Listens on port 8787.");
    expect(normalise(stripFootnotes(fact.replace("8787", "9090")))).not.toBe(
      "Listens on port 8787.",
    );
  });
});

describe("term check notices drift", () => {
  const fact =
    "Needs Node.js 22.19.0; listens on port 8787 with a 30s timeout. Start with `PORT=8787 npm start`. Deploys to deploy.example.com.";

  it("passes when the source states the same terms", () => {
    expect(checkTerms(fact, source).missing).toEqual([]);
  });

  it.each([
    ["changed number", "8787", "9090", "8787"],
    ["changed version", "22.19.0", "24.1.0", "22.19.0"],
    ["changed quantity", "30s timeout", "60s timeout", "30s"],
    ["changed command", "PORT=8787 npm start", "PORT=8787 npm run serve", "PORT=8787 npm start"],
    ["changed host", "deploy.example.com", "deploy2.example.com", "deploy.example.com"],
    ["case change in code", "Node.js", "node.js", "Node.js"],
  ])("%s", (_name, from, to, term) => {
    const changed = source.replaceAll(from, to);
    expect(checkTerms(fact, changed).missing).toContain(term);
  });

  it("a changed number before a slash (km/h)", () => {
    expect(checkTerms("100 km/h", "1000 km/h").missing).toEqual(["100 km"]);
  });

  it("removed text", () => {
    const changed = source.replace("Push to main; the pipeline deploys to deploy.example.com.", "");
    expect(checkTerms(fact, changed).missing).toEqual(["deploy.example.com"]);
  });
});

describe("term check: known misses", () => {
  it("negation is not detected", () => {
    const result = checkTerms(
      "Do not set `DEBUG=1` in production.",
      "Set `DEBUG=1` in production.",
    );
    expect(result.missing).toEqual([]); // known miss: reported as terms present
  });

  it("swapped values are not detected", () => {
    const result = checkTerms(
      "The API listens on 8080 and the admin UI on 9090.",
      "The API listens on 9090 and the admin UI on 8080.",
    );
    expect(result.missing).toEqual([]); // known miss
  });

  it("attribution is not checked", () => {
    const result = checkTerms(
      "service-a requires Node.js 22.19.0.",
      "service-b requires Node.js 22.19.0. See also service-a.",
    );
    expect(result.missing).toEqual([]); // known miss
  });

  it("a lone capitalised code after a quantity is not a term (since 1.6)", () => {
    // `1.6 L B6ZE` is the quantity `1.6 L`; the engine code `B6ZE` is a single capitalised word, so
    // it is not checked. Recorded because loosening the name rule made it pass.
    const result = checkTerms("The 1.6 L B6ZE engine.", "The 1.6 L BP engine.");
    expect(result.missing).toEqual([]); // known miss
  });

  it("a stray initial in front of a name is dropped, so a different initial passes", () => {
    // `X Window System` is checked as `Window System`: a leading single capital never starts a name.
    const result = checkTerms("The X Window System.", "The Y Window System.");
    expect(result.missing).toEqual([]); // known miss
  });

  it("plain words carry no terms", () => {
    const result = checkTerms("Caching is enabled by default.", "Caching is disabled by default.");
    expect(result).toEqual({ terms: [], found: [], missing: [], truncated: false }); // known miss: nothing to check
  });
});
