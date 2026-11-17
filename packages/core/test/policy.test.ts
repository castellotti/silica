import {
  governed,
  resolvePolicy,
  type StoreConfig,
  validateStoreConfig,
  type WriteRequest,
  type Writer,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";

function write(settings: Record<string, unknown> = {}): StoreConfig["write"] {
  const v = validateStoreConfig({
    sources: { allow: [{ kind: "http", host: "docs.example.com" }] },
    write: settings,
  });
  if (!v.ok) throw new Error("bad config");
  return v.value.write;
}

describe("resolvePolicy", () => {
  it("writes as a bot without asking on a server by default", () => {
    expect(resolvePolicy(write(), "server", false)).toMatchObject({
      mode: "bot",
      confirm: "never",
      allowed: true,
    });
  });

  it("writes locally and asks first in a shell with a person, by default", () => {
    for (const shell of ["cli", "claude-code", "pi"] as const) {
      expect(resolvePolicy(write(), shell, true)).toMatchObject({
        mode: "local",
        confirm: "interactive",
        allowed: true,
      });
    }
  });

  it("does not write when it must ask and cannot", () => {
    const policy = resolvePolicy(write(), "cli", false);
    expect(policy.allowed).toBe(false);
    expect(policy.reason).toContain("confirmation");
  });

  it("lets the store override the shell's defaults", () => {
    expect(resolvePolicy(write({ mode: "recipe", confirm: "never" }), "cli", false)).toMatchObject({
      mode: "recipe",
      allowed: true,
    });
    expect(resolvePolicy(write({ mode: "disabled" }), "server", true).allowed).toBe(false);
  });

  it("carries attribution and automerge through", () => {
    expect(
      resolvePolicy(write({ attribution: "credit", automerge: "never" }), "server", false),
    ).toMatchObject({
      attribution: "credit",
      automerge: "never",
    });
  });
});

describe("governed", () => {
  const request = { branch: "silica/x-1", title: "Update x" } as WriteRequest;
  const deadline = { expiresAt: Date.now() + 1000 };
  function inner(): Writer & { calls: number } {
    return {
      kind: "github",
      calls: 0,
      async propose() {
        this.calls++;
        return { status: "pr-opened", url: "u", detail: "ok" };
      },
    };
  }

  it("passes a change through when nothing is asked", async () => {
    const w = inner();
    const g = governed(w, resolvePolicy(write({ confirm: "never" }), "cli", false));
    expect(g.kind).toBe("github");
    expect((await g.propose(request, deadline)).status).toBe("pr-opened");
    expect(w.calls).toBe(1);
  });

  it("writes nothing when the policy does not allow it", async () => {
    const w = inner();
    const g = governed(w, resolvePolicy(write({ mode: "disabled" }), "cli", true));
    expect(g.kind).toBe("disabled");
    expect((await g.propose(request, deadline)).status).toBe("disabled");
    expect(w.calls).toBe(0);
  });

  it("asks first, and goes on only when the person agrees", async () => {
    const w = inner();
    const policy = resolvePolicy(write(), "cli", true);
    const no = await governed(w, policy, async () => false).propose(request, deadline);
    expect(no).toMatchObject({ status: "disabled" });
    expect(no.detail).toContain("not confirmed");
    expect(w.calls).toBe(0);
    const yes = await governed(w, policy, async () => true).propose(request, deadline);
    expect(yes.status).toBe("pr-opened");
    expect(w.calls).toBe(1);
  });

  it("does not wait for a person past the deadline", async () => {
    const w = inner();
    const policy = resolvePolicy(write(), "cli", true);
    const never = () => new Promise<boolean>(() => {});
    const out = await governed(w, policy, never).propose(request, { expiresAt: Date.now() + 20 });
    expect(out.status).toBe("disabled");
    expect(w.calls).toBe(0);
  });

  it("does not ask before returning a recipe, which writes nothing", async () => {
    const policy = resolvePolicy(write({ mode: "recipe" }), "cli", false);
    expect(policy.allowed).toBe(true);
    const w = inner();
    expect((await governed(w, policy).propose(request, deadline)).status).toBe("pr-opened");
  });
});
