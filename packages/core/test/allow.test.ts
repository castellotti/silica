import {
  type AllowRule,
  isAllowedBy,
  isSourcePermitted,
  parseGitRepo,
  parseHttpsUrl,
  type SourceRecipe,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";

const git = (repo: string, path = "README.md"): SourceRecipe => ({ kind: "git", repo, path });
const http = (url: string): SourceRecipe => ({ kind: "http", url });
const file = (path: string): SourceRecipe => ({ kind: "file", path });

describe("git rules", () => {
  const rules: AllowRule[] = [{ kind: "git", host: "github.com", repo: "example-org/*" }];

  it.each([
    "https://github.com/example-org/service-a",
    "https://github.com/example-org/service-a.git",
    "https://GitHub.com/example-org/service-a/",
    "https://github.com:443/example-org/service-a",
    "ssh://git@github.com/example-org/service-a.git",
    "git@github.com:example-org/service-a.git",
  ])("allows %s", (repo) => {
    expect(isAllowedBy(git(repo), rules)).toBe(true);
  });

  it.each([
    ["another owner", "https://github.com/example-org-evil/service-a"],
    ["an owner prefix", "https://github.com/example/service-a"],
    ["a host suffix", "https://github.com.evil.example/example-org/service-a"],
    ["a host prefix", "https://evilgithub.com/example-org/service-a"],
    ["a subdomain", "https://gist.github.com/example-org/service-a"],
    ["another port", "https://github.com:8443/example-org/service-a"],
    ["user info over https", "https://user@github.com/example-org/service-a"],
    ["a password over ssh", "ssh://git:pw@github.com/example-org/service-a"],
    ["plain http", "http://github.com/example-org/service-a"],
    ["the git protocol", "git://github.com/example-org/service-a"],
    ["a file URL", "file:///srv/example-org/service-a"],
    ["a nested group under a two-segment rule", "https://github.com/example-org/group/service-a"],
    ["a dot-dot owner", "https://github.com/../service-a"],
    ["an IP literal", "https://[::1]/example-org/service-a"],
    ["a trailing dot host", "https://github.com./example-org/service-a"],
    ["a query", "https://github.com/example-org/service-a?x=1"],
    ["a leading dash in the name", "git@github.com:example-org/-service-a"],
    ["a leading dash in the owner", "https://github.com/-example-org/service-a"],
    ["a tab", "https://github.com/example-org/serv\tice-a"],
    ["port zero", "https://github.com:0/example-org/service-a"],
    ["a local path", "/srv/git/service-a"],
  ])("refuses %s", (_name, repo) => {
    expect(isAllowedBy(git(repo), rules)).toBe(false);
  });

  it("matches repository globs case-sensitively, '*' within one segment", () => {
    const r: AllowRule[] = [{ kind: "git", host: "github.com", repo: "example-org/service-*" }];
    expect(isAllowedBy(git("https://github.com/example-org/service-a"), r)).toBe(true);
    expect(isAllowedBy(git("https://github.com/example-org/tool-a"), r)).toBe(false);
    expect(isAllowedBy(git("https://github.com/Example-Org/service-a"), r)).toBe(false);
  });

  it("matches nested groups only by a rule with the same number of segments", () => {
    const r: AllowRule[] = [{ kind: "git", host: "gitlab.example.com", repo: "team-x/infra/*" }];
    expect(isAllowedBy(git("https://gitlab.example.com/team-x/infra/service-a.git"), r)).toBe(true);
    expect(isAllowedBy(git("git@gitlab.example.com:team-x/infra/service-a"), r)).toBe(true);
    expect(isAllowedBy(git("https://gitlab.example.com/team-x/service-a"), r)).toBe(false);
    expect(isAllowedBy(git("https://gitlab.example.com/team-x/infra/deep/service-a"), r)).toBe(
      false,
    );
    expect(isAllowedBy(git("https://gitlab.example.com/team-x/other/service-a"), r)).toBe(false);
    expect(isAllowedBy(git("https://gitlab.example.com/team-x/../infra/service-a"), r)).toBe(false);
    expect(parseGitRepo(`https://gitlab.example.com/${"g/".repeat(21)}x`)).toBeUndefined();
  });

  it("matches a path rule by whole segments", () => {
    const r: AllowRule[] = [{ kind: "git", host: "github.com", path: "docs" }];
    const repo = "https://github.com/example-org/service-a";
    expect(isAllowedBy(git(repo, "docs"), r)).toBe(true);
    expect(isAllowedBy(git(repo, "docs/run.md"), r)).toBe(true);
    expect(isAllowedBy(git(repo, "./docs/run.md"), r)).toBe(true);
    expect(isAllowedBy(git(repo, "docs-private/run.md"), r)).toBe(false);
    expect(isAllowedBy(git(repo, "README.md"), r)).toBe(false);
    expect(isAllowedBy(git(repo, "docs/../secrets.md"), r)).toBe(false);
    expect(isAllowedBy(git(repo, "/docs/run.md"), r)).toBe(false);
  });

  it("matches wildcard hosts on subdomains only", () => {
    const r: AllowRule[] = [{ kind: "git", host: "*.example.com" }];
    expect(isAllowedBy(git("https://git.example.com/team-x/service-a"), r)).toBe(true);
    expect(isAllowedBy(git("https://a.b.example.com/team-x/service-a"), r)).toBe(true);
    expect(isAllowedBy(git("https://example.com/team-x/service-a"), r)).toBe(false);
    expect(isAllowedBy(git("https://badexample.com/team-x/service-a"), r)).toBe(false);
  });

  it("matches a rule port only on that port", () => {
    const r: AllowRule[] = [{ kind: "git", host: "git.example.com:8443" }];
    expect(isAllowedBy(git("https://git.example.com:8443/team-x/service-a"), r)).toBe(true);
    expect(isAllowedBy(git("https://git.example.com/team-x/service-a"), r)).toBe(false);
  });

  it("parses remotes", () => {
    expect(parseGitRepo("git@github.com:example-org/service-a.git")).toEqual({
      host: "github.com",
      port: undefined,
      defaultPort: "22",
      segments: ["example-org", "service-a"],
    });
    expect(parseGitRepo("ssh://git@github.com:22/example-org/service-a")?.port).toBeUndefined();
    expect(parseGitRepo("ssh://git@github.com:2222/example-org/service-a")?.port).toBe("2222");
  });

  it("stays fast on adversarial globs", () => {
    const r: AllowRule[] = [{ kind: "git", host: "github.com", repo: `${"a*".repeat(40)}b/x` }];
    const started = performance.now();
    isAllowedBy(git(`https://github.com/${"a".repeat(100)}/x`), r);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("http rules", () => {
  const rules: AllowRule[] = [{ kind: "http", host: "docs.example.com", path: "/service-a" }];

  it.each([
    "https://docs.example.com/service-a",
    "https://docs.example.com/service-a/run.html",
    "https://DOCS.example.com/service-a/run.html?x=1#y",
    "https://docs.example.com/service-a/%20space",
  ])("allows %s", (url) => {
    expect(isAllowedBy(http(url), rules)).toBe(true);
  });

  it.each([
    ["a sibling prefix", "https://docs.example.com/service-ab"],
    ["another path", "https://docs.example.com/service-b"],
    ["dot segments", "https://docs.example.com/service-a/../admin"],
    ["a single dot segment", "https://docs.example.com/service-a/./x"],
    ["an encoded dot", "https://docs.example.com/service-a/%2e%2e/admin"],
    ["an encoded slash", "https://docs.example.com/service-a%2F..%2Fadmin"],
    ["a backslash", "https://docs.example.com/service-a\\..\\admin"],
    ["plain http", "http://docs.example.com/service-a"],
    ["user info", "https://docs.example.com@evil.example/service-a"],
    ["a host suffix", "https://docs.example.com.evil.example/service-a"],
    ["no path", "https://docs.example.com"],
    ["a non-URL", "docs.example.com/service-a"],
    ["a tab inside a dot segment", "https://docs.example.com/service-a/.\t./admin"],
    ["newlines inside a dot segment", "https://docs.example.com/service-a/.\n./.\r./admin"],
    ["a space", "https://docs.example.com/service-a/ ../admin"],
    ["a path parameter after dots", "https://docs.example.com/service-a/..;/admin"],
    ["a path parameter", "https://docs.example.com/service-a;x=1"],
  ])("refuses %s", (_name, url) => {
    expect(isAllowedBy(http(url), rules)).toBe(false);
  });

  it("refuses user info even when the host after it matches a wildcard", () => {
    const r: AllowRule[] = [{ kind: "http", host: "*.example.com" }];
    expect(isAllowedBy(http("https://a.example.com/x"), r)).toBe(true);
    expect(isAllowedBy(http("https://user@a.example.com/x"), r)).toBe(false);
    expect(isAllowedBy(http("https://a.example.com%2f@b.example.com/x"), r)).toBe(false);
  });

  it("allows any path without a path rule, even encoded ones", () => {
    const r: AllowRule[] = [{ kind: "http", host: "docs.example.com" }];
    expect(isAllowedBy(http("https://docs.example.com"), r)).toBe(true);
    expect(isAllowedBy(http("https://docs.example.com/a%2Fb"), r)).toBe(true);
  });

  it.each([
    ["IPv4", "https://127.0.0.1/x", "127.0.0.1"],
    ["hex IPv4", "https://0x7f000001/x", "0x7f000001"],
    ["a numeric last label", "https://a.123/x", "a.123"],
  ])("refuses %s hosts even when a rule names them", (_name, url, host) => {
    expect(parseHttpsUrl(url)).toBeUndefined();
    expect(isAllowedBy(http(url), [{ kind: "http", host }])).toBe(false);
  });

  it.each([
    ["port 0", "https://docs.example.com:0/x"],
    ["port 65536", "https://docs.example.com:65536/x"],
    ["port 99999", "https://docs.example.com:99999/x"],
  ])("refuses %s", (_name, url) => {
    expect(parseHttpsUrl(url)).toBeUndefined();
  });

  it("normalises rule ports like URL ports", () => {
    expect(
      isAllowedBy(http("https://docs.example.com/x"), [
        { kind: "http", host: "docs.example.com:443" },
      ]),
    ).toBe(true);
    expect(
      isAllowedBy(http("https://docs.example.com:8443/x"), [
        { kind: "http", host: "docs.example.com:08443" },
      ]),
    ).toBe(true);
    expect(
      isAllowedBy(http("https://docs.example.com/x"), [
        { kind: "http", host: "docs.example.com:0" },
      ]),
    ).toBe(false);
    expect(
      isAllowedBy(git("git@github.com:example-org/service-a"), [
        { kind: "git", host: "github.com:22" },
      ]),
    ).toBe(true);
    expect(
      isAllowedBy(git("https://github.com/example-org/service-a"), [
        { kind: "git", host: "github.com:22" },
      ]),
    ).toBe(false);
  });

  it("parses URLs", () => {
    expect(parseHttpsUrl("https://docs.example.com:443?q")).toEqual({
      host: "docs.example.com",
      port: undefined,
      path: "/",
    });
  });
});

describe("file rules", () => {
  it("matches relative and absolute paths separately, by whole segments", () => {
    const rel: AllowRule[] = [{ kind: "file", path: "sources" }];
    expect(isAllowedBy(file("sources/readme.md"), rel)).toBe(true);
    expect(isAllowedBy(file("./sources/readme.md"), rel)).toBe(true);
    expect(isAllowedBy(file("sources-old/readme.md"), rel)).toBe(false);
    expect(isAllowedBy(file("sources/../secret.md"), rel)).toBe(false);
    expect(isAllowedBy(file("/sources/readme.md"), rel)).toBe(false);
    const abs: AllowRule[] = [{ kind: "file", path: "/srv/sources/" }];
    expect(isAllowedBy(file("/srv/sources/readme.md"), abs)).toBe(true);
    expect(isAllowedBy(file("srv/sources/readme.md"), abs)).toBe(false);
    expect(isAllowedBy(file("C:/srv/sources/readme.md"), abs)).toBe(false);
    expect(isAllowedBy(file("/srv/sources\\..\\x"), abs)).toBe(false);
    expect(isAllowedBy(file("/srv/sources/.\t./x"), abs)).toBe(false);
    expect(isAllowedBy(file("/srv/sources/my notes.md"), abs)).toBe(true);
  });

  it("never matches through a rule with '..'", () => {
    expect(isAllowedBy(file("x/a.md"), [{ kind: "file", path: "x/../x" }])).toBe(false);
  });
});

describe("store allowlist and deployment egress", () => {
  const recipe = http("https://docs.example.com/a");
  const store: AllowRule[] = [{ kind: "http", host: "docs.example.com" }];

  it("needs the store to allow the source", () => {
    expect(isSourcePermitted(recipe, [], undefined)).toBe(false);
    expect(isSourcePermitted(recipe, store, undefined)).toBe(true);
  });

  it("needs egress to allow it too when egress is set", () => {
    expect(isSourcePermitted(recipe, store, [])).toBe(false);
    expect(isSourcePermitted(recipe, store, [{ kind: "http", host: "other.example.com" }])).toBe(
      false,
    );
    expect(isSourcePermitted(recipe, store, store)).toBe(true);
  });

  it("does not let a rule of another kind match", () => {
    expect(isAllowedBy(recipe, [{ kind: "git", host: "docs.example.com" }])).toBe(false);
    expect(isAllowedBy({ kind: "attested" }, store)).toBe(false);
  });
});
