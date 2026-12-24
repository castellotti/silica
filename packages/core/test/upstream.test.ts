import { describe, expect, it } from "vitest";
import {
  applyUpstreamEdit,
  factLabel,
  sameGitRepo,
  upstreamBranch,
  upstreamPathProblem,
  upstreamText,
  validateUpstreamEdit,
} from "../src/index.ts";

const README = [
  "# Service",
  "",
  "A small service.",
  "",
  "## Running",
  "",
  "Start it with `npm start`.",
  "",
  "### Options",
  "",
  "Flags go here.",
  "",
  "## Contact",
  "",
  "The team.",
  "",
].join("\n");

describe("validateUpstreamEdit", () => {
  it("takes a plain edit and trims the heading", () => {
    const r = validateUpstreamEdit({ kind: "append-section", heading: " Port ", text: "9090" });
    expect(r).toEqual({
      ok: true,
      value: { kind: "append-section", heading: "Port", text: "9090" },
    });
  });

  it.each([
    [{ kind: "move", heading: "A", text: "x" }, "kind"],
    [{ kind: "append-section", heading: "", text: "x" }, "heading"],
    [{ kind: "append-section", heading: "## A", text: "x" }, "heading"],
    [{ kind: "append-section", heading: "A\nB", text: "x" }, "heading"],
    [{ kind: "append-section", heading: "A\u202eB", text: "x" }, "heading"],
    [{ kind: "append-section", heading: "A", level: 7, text: "x" }, "level"],
    [{ kind: "append-section", heading: "A", text: "  " }, "text"],
    [{ kind: "append-section", heading: "A", text: "a\u0007b" }, "control"],
    [{ kind: "append-section", heading: "A", text: "x", extra: 1 }, "unknown"],
  ])("refuses %j", (edit, word) => {
    const r = validateUpstreamEdit(edit);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail.toLowerCase()).toContain(word);
  });
});

describe("upstreamPathProblem", () => {
  it("takes a relative markdown path", () => {
    expect(upstreamPathProblem("README.md")).toBeUndefined();
    expect(upstreamPathProblem("docs/ops.md")).toBeUndefined();
  });

  it.each(["/README.md", "../README.md", "docs/../README.md", "docs//a.md", "a\\b.md", "./a.md"])(
    "refuses %s",
    (path) => expect(upstreamPathProblem(path)).toContain("relative"),
  );

  it("refuses anything but markdown", () => {
    expect(upstreamPathProblem("package.json")).toContain("markdown");
    expect(upstreamPathProblem("README.markdown")).toContain("markdown");
  });
});

describe("applyUpstreamEdit", () => {
  it("appends a section at the end", () => {
    const r = applyUpstreamEdit(README, {
      kind: "append-section",
      heading: "Port",
      text: "It listens on port 9090.\n",
    });
    expect(r).toMatchObject({ ok: true, heading: "Port", level: 2 });
    if (r.ok) {
      expect(r.text).toBe(`${README}\n## Port\n\nIt listens on port 9090.\n`);
    }
  });

  it("appends to a file without a final newline, at the level asked", () => {
    const r = applyUpstreamEdit("# Title\n\nText", {
      kind: "append-section",
      heading: "Port",
      level: 3,
      text: "9090",
    });
    expect(r).toMatchObject({ ok: true, level: 3, text: "# Title\n\nText\n\n### Port\n\n9090\n" });
  });

  it("keeps CRLF line endings", () => {
    const r = applyUpstreamEdit("# T\r\n\r\nText\r\n", {
      kind: "append-section",
      heading: "Port",
      text: "a\nb",
    });
    expect(r.ok && r.text).toBe("# T\r\n\r\nText\r\n\r\n## Port\r\n\r\na\r\nb\r\n");
  });

  it("keeps each line's own ending where a file mixes them", () => {
    const mixed = applyUpstreamEdit("# T\r\n\nText\n", {
      kind: "append-section",
      heading: "Port",
      text: "a",
    });
    expect(mixed.ok && mixed.text).toBe("# T\r\n\nText\n\r\n## Port\r\n\r\na\r\n");
    const cr = applyUpstreamEdit("# T\r\rText\r", {
      kind: "replace-section",
      heading: "T",
      text: "New",
    });
    expect(cr.ok && cr.text).toBe("# T\r\rNew\r");
  });

  it("refuses to append a section that exists at that level, but not at another", () => {
    const same = applyUpstreamEdit(README, {
      kind: "append-section",
      heading: "Running",
      text: "x",
    });
    expect(same).toMatchObject({ ok: false });
    if (!same.ok) expect(same.detail).toContain("replace it");
    const other = applyUpstreamEdit(README, {
      kind: "append-section",
      heading: "Running",
      level: 3,
      text: "x",
    });
    expect(other.ok).toBe(true);
  });

  it("replaces a section's own text and keeps its subsections", () => {
    const r = applyUpstreamEdit(README, {
      kind: "replace-section",
      heading: "Running",
      text: "Start it with `npm start -- --port 9090`.",
    });
    expect(r).toMatchObject({ ok: true, level: 2 });
    if (r.ok) {
      expect(r.text).toBe(
        README.replace("Start it with `npm start`.", "Start it with `npm start -- --port 9090`."),
      );
    }
  });

  it("replaces the last section of a file", () => {
    const r = applyUpstreamEdit(README, {
      kind: "replace-section",
      heading: "Contact",
      text: "Ops.",
    });
    expect(r.ok && r.text).toBe(README.replace("The team.", "Ops."));
  });

  it("refuses to replace a section that holds definitions other sections may use", () => {
    const text =
      "# S\n\nSee the [docs][d].\n\n## Port\n\nPort 8080.[^1]\n\n[d]: https://docs.example.com\n[^1]: A note.\n";
    const r = applyUpstreamEdit(text, { kind: "replace-section", heading: "Port", text: "9090" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toContain("definitions");
    // A definition inside a code block defines nothing.
    const code = "# S\n\n## Port\n\n```\n[d]: x\n```\n";
    expect(
      applyUpstreamEdit(code, { kind: "replace-section", heading: "Port", text: "9090" }).ok,
    ).toBe(true);
    // One after a code block still does.
    expect(
      applyUpstreamEdit(`${code}\n[e]: y\n`, {
        kind: "replace-section",
        heading: "Port",
        text: "9090",
      }).ok,
    ).toBe(false);
  });

  it("refuses text that could hide or redefine other parts of the file", () => {
    for (const text of ["Port 9090. <!-- hidden", "Port 9090.\n\n[d]: https://x.example.com"]) {
      expect(applyUpstreamEdit(README, { kind: "append-section", heading: "Port", text }).ok).toBe(
        false,
      );
    }
    expect(
      applyUpstreamEdit(README, {
        kind: "append-section",
        heading: "Port",
        text: "Port 9090. <!-- a note -->\n\n```\n[d]: x\n```",
      }).ok,
    ).toBe(true);
    const r = applyUpstreamEdit("# T\n\n<!-- draft\n", {
      kind: "append-section",
      heading: "Port",
      text: "9090",
    });
    expect(r.ok).toBe(false);
  });

  it("needs a level when a heading is repeated at several levels", () => {
    const text = "# A\n\none\n\n## A\n\ntwo\n";
    const vague = applyUpstreamEdit(text, { kind: "replace-section", heading: "A", text: "x" });
    expect(vague.ok).toBe(false);
    if (!vague.ok) expect(vague.detail).toContain("give the level");
    const exact = applyUpstreamEdit(text, {
      kind: "replace-section",
      heading: "A",
      level: 2,
      text: "x",
    });
    expect(exact.ok && exact.text).toBe("# A\n\none\n\n## A\n\nx\n");
  });

  it("refuses a section that is not there", () => {
    const r = applyUpstreamEdit(README, { kind: "replace-section", heading: "Port", text: "x" });
    expect(r.ok).toBe(false);
  });

  it.each([
    ["a heading", "Port 9090.\n\n## Other\n\ntext"],
    ["a subsection", "Port 9090.\n\n### Deeper"],
    ["an unclosed code block", "```bash\nnpm start"],
  ])("refuses text that holds %s", (_what, text) => {
    const r = applyUpstreamEdit(README, { kind: "replace-section", heading: "Running", text });
    expect(r.ok).toBe(false);
  });
});

describe("sameGitRepo", () => {
  it("matches the https and ssh forms of one repository", () => {
    expect(
      sameGitRepo("https://git.example.com/team/service", "git@git.example.com:team/service.git"),
    ).toBe(true);
    expect(
      sameGitRepo(
        "https://Git.Example.com/team/service.git",
        "https://git.example.com/team/service/",
      ),
    ).toBe(true);
  });

  it("tells ports apart within https or ssh", () => {
    expect(
      sameGitRepo(
        "https://git.example.com/team/service",
        "https://git.example.com:8443/team/service",
      ),
    ).toBe(false);
    expect(
      sameGitRepo(
        "https://git.example.com:443/team/service",
        "https://git.example.com/team/service",
      ),
    ).toBe(true);
  });

  it("tells other repositories apart", () => {
    expect(
      sameGitRepo("https://git.example.com/team/service", "https://git.example.com/team/other"),
    ).toBe(false);
    expect(sameGitRepo("https://git.example.com/team/service", "not a remote")).toBe(false);
  });
});

describe("upstream text", () => {
  const fact = {
    key: "services/service-b#port" as const,
    title: "Service B",
    at: { section: "Port" },
  };
  const attest = {
    by: "human:alex",
    at: "2026-12-01T10:00:00Z",
    expires: "2027-06-01T00:00:00Z",
    ref: "notes/2026-12-01",
    said: "It moved to 9090.",
  };
  const target = { repo: "https://git.example.com/team/service-b", path: "README.md" };
  const edit = { kind: "append-section" as const, heading: "Port", text: "9090" };

  it("gives one branch per fact, file and edit", () => {
    const a = upstreamBranch(fact.key, target, edit);
    expect(a).toMatch(/^silica\/upstream-services-service-b-port-[0-9a-f]{8}$/);
    expect(upstreamBranch(fact.key, { ...target, repo: `${target.repo}.git` }, edit)).toBe(a);
    expect(upstreamBranch(fact.key, target, { ...edit, text: "9091" })).not.toBe(a);
    expect(upstreamBranch(fact.key, { ...target, path: "docs/a.md" }, edit)).not.toBe(a);
  });

  it("labels a fact by its concept and section", () => {
    expect(factLabel(fact)).toBe("Service B: Port");
    expect(factLabel({ title: "A note", at: { section: "A note" } })).toBe("A note");
  });

  it("says whose word it is only where the store credits people", () => {
    const base = {
      store: "main",
      fact,
      attest,
      edit: { heading: "Port", level: 2 },
      mode: "pinned" as const,
      target,
    };
    const credited = upstreamText({ ...base, credit: true });
    expect(credited.title).toBe("Record: Service B: Port");
    expect(credited.body).toContain("Attested by: `human:alex`");
    expect(credited.body).toContain("`notes/2026-12-01`");
    expect(credited.body).toContain("It moved to 9090.");
    expect(credited.body).toContain("written by whoever proposed");
    const anonymous = upstreamText({ ...base, credit: false });
    expect(anonymous.body).not.toContain("human:alex");
    expect(anonymous.commitMessage).not.toContain("human:alex");
  });
});
