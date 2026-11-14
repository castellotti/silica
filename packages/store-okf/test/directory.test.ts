import { describe, expect, it } from "vitest";
import { OkfStore } from "../src/store.ts";
import { brief, concept, git, md, tempBundle } from "./helpers.ts";

const DIRECTORY_FIXTURE = new URL("../../../fixtures/store-directory", import.meta.url).pathname;

const DIRECTORY_CONFIG = md("format: okf", "role: directory");

const listing = (id: string, extra: string[] = []) => [
  "x-silica:",
  "  v: 1",
  "  store:",
  `    id: ${id}`,
  `    remote: https://example.com/${id}.git`,
  "    audience: public",
  "    access: none",
  ...extra,
];

const entry = (id: string, title = id) =>
  concept(["type: Knowledge Store", `title: ${title}`, ...listing(id)], `# ${title}`);

async function directory(files: Record<string, string>, config = DIRECTORY_CONFIG) {
  const root = await tempBundle({ ".silica/config.yaml": config, ...files });
  return new OkfStore({ id: "dir", root });
}

describe("directory stores", () => {
  it("lists the stores of the fixture directory with the concept's own words", async () => {
    const store = new OkfStore({ id: "dir", root: DIRECTORY_FIXTURE });
    const snapshot = await store.snapshot();
    expect(snapshot.listings()).toEqual([
      {
        concept: "stores/service-a-ops",
        title: "Service A operations",
        description: "Ports, limits and runbooks of service A.",
        tags: ["service-a", "runbook"],
        id: "service-a-ops",
        remote: "https://example.com/silica-store-service-a-ops.git",
        branch: "main",
        format: "okf",
        audience: "public",
        access: "none",
      },
      {
        concept: "stores/team-x-handbook",
        title: "Team X handbook",
        description: "Onboarding and working agreements of team X.",
        tags: ["team-x", "handbook", "onboarding"],
        id: "team-x-handbook",
        remote: "https://example.com/silica-store-team-x.git",
        format: "okf",
        audience: "restricted",
        access: "membership of team-x",
      },
    ]);
    expect(snapshot.config.role).toBe("directory");
    const check = await store.check();
    expect(check.errors).toEqual([]);
  });

  it("reports two entries with one store id and lists only the first", async () => {
    const store = await directory({
      "stores/a.md": entry("service-a"),
      "stores/b.md": entry("service-a", "Another"),
    });
    const { errors } = await store.check();
    expect(brief(errors)).toEqual(["error directory-entry stores/b.md x-silica.store.id"]);
    expect(errors[0]?.message).toContain("already listed by stores/a.md");
    const listings = (await store.snapshot()).listings();
    expect(listings.map((l) => l.concept)).toEqual(["stores/a"]);
  });

  it("needs x-silica.store on a Knowledge Store concept", async () => {
    const store = await directory({
      "stores/a.md": concept(["type: Knowledge Store", "title: A"], "# A"),
    });
    expect(brief((await store.check()).errors)).toEqual([
      "error directory-entry stores/a.md x-silica",
    ]);
    expect((await store.snapshot()).listings()).toEqual([]);
  });

  it("does not add a second error when the x-silica block is itself invalid", async () => {
    const store = await directory({
      "stores/a.md": concept(
        [
          "type: Knowledge Store",
          "x-silica:",
          "  v: 1",
          "  store: { id: service-a, remote: 'https://user:pw@example.com/a.git', audience: public, access: none }",
        ],
        "# A",
      ),
    });
    const rules = (await store.check()).errors.map((e) => `${e.rule} ${e.path}`);
    expect(rules).toEqual(["x-silica x-silica.store.remote"]);
    expect((await store.snapshot()).listings()).toEqual([]);
  });

  it("rejects a listing on a concept that is not a Knowledge Store", async () => {
    const store = await directory({
      "stores/a.md": concept(["type: Note", "title: A", ...listing("service-a")], "# A"),
    });
    expect(brief((await store.check()).errors)).toEqual(["error directory-entry stores/a.md type"]);
    expect((await store.snapshot()).listings()).toEqual([]);
  });

  it("serves no listings from a store whose role is store, and warns about the entry", async () => {
    const store = await directory(
      { "stores/a.md": entry("service-a") },
      md("format: okf", "role: store"),
    );
    const check = await store.check();
    expect(brief(check.warnings)).toEqual(["warning directory-entry stores/a.md x-silica.store"]);
    expect((await store.snapshot()).listings()).toEqual([]);
  });

  it("does not require x-silica on a Knowledge Store concept in an ordinary store", async () => {
    const store = await directory(
      { "notes/a.md": concept(["type: Knowledge Store", "title: A"], "# A") },
      md("format: okf", "role: store"),
    );
    expect((await store.check()).errors).toEqual([]);
  });

  it("is read from a git work tree like any store", async () => {
    const store = await directory({ "stores/a.md": entry("service-a") });
    git(store.root, "init", "-q");
    git(store.root, "add", "-A");
    git(store.root, "commit", "-q", "-m", "directory");
    const snapshot = await store.snapshot();
    expect(snapshot.revision).toBe(git(store.root, "rev-parse", "HEAD"));
    expect(snapshot.listings()).toHaveLength(1);
  });
});
