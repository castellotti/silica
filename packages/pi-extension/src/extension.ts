// The Silica extension for Pi. Without a server in the settings it runs an engine in Pi's own
// process and registers the tools against it; with one, it hands the server to Pi's MCP
// support and registers no tools of its own. `/silica` shows what Silica holds, either way.

import { homedir } from "node:os";
import { Engine, findDeployment } from "@castellotti/runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadSettings, type Settings } from "./config.ts";
import { describeChange } from "./diff.ts";
import {
  LOOKUP_DEADLINE_MS,
  noCounters,
  registerGate,
  registerInjection,
  type Turn,
} from "./hooks.ts";
import { hostModelResearcher } from "./researcher.ts";
import { registerTools } from "./tools.ts";

/** The name Pi gives the remote server; its tools are `mcp__silica__<tool>`. */
export const SERVER_NAME = "silica";

export interface ExtensionOptions {
  /** Pi's agent directory; default: Pi's own. */
  agentDir?: string;
  /** The environment the engine and the deployment search see; default: the process's. */
  env?: NodeJS.ProcessEnv;
}

/** What the extension needs of the context of a call, which a tool, a hook and a command share. */
type Context = ExtensionContext;

interface Running {
  key: string;
  trusted: boolean;
  /** The context of the latest call: where a question for the person, or for the model, goes. */
  ctx?: Context;
  settings: Promise<Settings>;
  engine?: Promise<Engine>;
}

export function createSilicaExtension(options: ExtensionOptions = {}) {
  const env = options.env ?? process.env;

  return async function silica(pi: ExtensionAPI): Promise<void> {
    const agentDir = options.agentDir ?? getAgentDir();

    // Where the questions go is decided by the agent directory's file alone, at load, so the
    // tools Pi offers do not change when a project is opened.
    const global = await loadSettings({ agentDir, cwd: homedir(), trusted: false });
    const remote = global.settings.server;
    // What the hooks remember of the turn, and count; one per extension, since Pi runs one turn at a time.
    const turn: Turn = { pending: false, blocked: false };
    const counters = noCounters();
    if (remote !== undefined) {
      registerGate(pi, turn, counters, async () => global.settings.hooks !== false);
      pi.registerMcpServer(SERVER_NAME, {
        url: remote.url,
        ...(remote.tokenEnv !== undefined
          ? { headers: { Authorization: `Bearer \${${remote.tokenEnv}}` } }
          : {}),
        exposure: "direct",
        description: "Silica: look facts up in a knowledge store and see how far they were checked",
      });
      pi.registerCommand("silica", {
        description: "Show where Silica runs",
        handler: async (_args, ctx) => {
          ctx.ui.notify(`Silica is served by ${remote.url} (see /mcp).`, "info");
        },
      });
      return;
    }

    let running: Running | undefined;

    const settingsFor = (ctx: Context): Running => {
      const trusted = ctx.isProjectTrusted();
      // Whether a person can be asked is fixed when the engine starts, so it is part of the key.
      const key = `${ctx.cwd}\n${trusted}\n${ctx.hasUI}`;
      if (running?.key !== key) {
        // Work for another folder or another trust decision gets its own engine; the old one is
        // finished first so that two never write the same state directory.
        void stop();
        running = {
          key,
          trusted,
          // A file that does not fit is not skipped: the answers would come from a store other
          // than the one the person set up. The call fails and says why.
          settings: loadSettings({ agentDir, cwd: ctx.cwd, trusted }).then((l) => {
            if (l.problems.length > 0) {
              throw new Error(`The Silica settings are not usable. ${l.problems.join(" ")}`);
            }
            return l.settings;
          }),
        };
      }
      return running;
    };

    const engineFor = (ctx: Context): Promise<Engine> => {
      const run = settingsFor(ctx);
      run.ctx = ctx;
      run.engine ??= run.settings.then(async (settings) => {
        // An untrusted project's own files (silica.config.yaml, .silica.yaml) are not looked for:
        // they could name stores and remotes the person never chose.
        const found = await findDeployment({
          ...(settings.config !== undefined ? { config: settings.config } : {}),
          env,
          cwd: run.trusted ? ctx.cwd : agentDir,
        });
        return Engine.start({
          ...found,
          allowLocalRemotes: env.SILICA_ALLOW_LOCAL_REMOTES === "1",
          shell: "pi",
          // A person can be asked only where Pi has a UI; without one, a store that asks first is
          // never written to.
          ...(ctx.hasUI
            ? {
                confirm: async (req) =>
                  (await run.ctx?.ui.confirm(
                    req.repo !== undefined
                      ? `Silica: propose a change to ${req.repo}?`
                      : "Silica: write to the store?",
                    describeChange(req),
                  )) === true,
              }
            : {}),
          ...(settings.research === "host-model"
            ? { researcher: hostModelResearcher(() => run.ctx) }
            : {}),
        });
      });
      // A failed start is tried again by the next call.
      run.engine.catch(() => {
        if (running === run) delete run.engine;
      });
      return run.engine;
    };

    async function stop(): Promise<void> {
      const done = running;
      running = undefined;
      const engine = await done?.engine?.catch(() => undefined);
      if (engine === undefined) return;
      try {
        await engine.settled();
      } finally {
        engine.close();
      }
    }

    registerTools(pi, {
      engine: engineFor,
      settings: (ctx) => settingsFor(ctx).settings,
    });

    pi.on("session_shutdown", () => stop());

    const hooksOn = async (ctx: Context) =>
      (await settingsFor(ctx).settings.catch(() => undefined))?.hooks !== false;
    registerGate(pi, turn, counters, hooksOn);
    registerInjection(pi, counters, async (ctx, query) => {
      const settings = await settingsFor(ctx).settings;
      if (settings.hooks === false) return undefined;
      const engine = await engineFor(ctx);
      // Looking a prompt up proposes no change to a store, whatever the store's write settings.
      const result = await engine.lookupAny(
        { query, ...(settings.store !== undefined ? { store: settings.store } : {}) },
        LOOKUP_DEADLINE_MS,
        // No change to a store, and nothing recorded: a prompt such as "thanks" is not a gap.
        { readOnly: true, record: false },
      );
      // Nothing matched: say nothing, so a prompt the store has no bearing on costs no context.
      return result.facts.length === 0 && result.gaps.length === 0 ? undefined : result.summary;
    });

    pi.registerCommand("silica", {
      description: "Show the Silica stores (status) or the questions they could not answer (gaps)",
      getArgumentCompletions: (prefix) => {
        const all = ["status", "gaps"].filter((w) => w.startsWith(prefix.trim()));
        return all.length > 0 ? all.map((value) => ({ value, label: value })) : null;
      },
      handler: async (args, ctx) => {
        const word = args.trim().split(/\s+/)[0] || "status";
        if (word !== "status" && word !== "gaps") {
          ctx.ui.notify("Usage: /silica [status|gaps]", "warning");
          return;
        }
        try {
          const engine = await engineFor(ctx);
          // A lookup records its gap without making the answer wait; list them once they are on disk.
          await engine.settled();
          ctx.ui.notify(
            word === "gaps" ? await gapsText(engine) : await statusText(engine),
            "info",
          );
        } catch (e) {
          ctx.ui.notify(`Silica could not do this: ${(e as Error).message}`, "error");
        }
      },
    });
  };
}

async function statusText(engine: Engine): Promise<string> {
  const [policies, counters, gaps] = await Promise.all([
    engine.writePolicies(),
    engine.state.counters(),
    engine.state.listGaps(),
  ]);
  const write = new Map(policies.map((p) => [p.store, p.policy]));
  const days = Object.values(counters.days);
  const total = days.reduce((n, d) => n + d.lookups, 0);
  const missed = days.reduce((n, d) => n + d.notCovered, 0);
  const stores = engine.stores().map((s) => {
    const policy = write.get(s.id);
    const mode = policy ? `, write ${policy.mode}${policy.allowed ? "" : " (off)"}` : "";
    return `  ${s.id}: ${s.state}${s.lastRefresh ? `, refreshed ${s.lastRefresh}` : ""}${mode}`;
  });
  return [
    `Silica: ${stores.length} store(s)`,
    ...stores,
    `Lookups: ${total} (${missed} not covered) over ${days.length} day(s).`,
    `Gaps: ${gaps.filter((g) => g.status === "open").length} open of ${gaps.length}.`,
  ].join("\n");
}

async function gapsText(engine: Engine): Promise<string> {
  const gaps = (await engine.state.listGaps()).filter((g) => g.status === "open");
  if (gaps.length === 0) return "Silica: no open gaps.";
  const lines = gaps
    .slice(0, 20)
    .map((g) => `  ${g.id}  ${g.store}: ${g.key ?? g.terms.join(" ")} (asked ${g.count}x)`);
  const more = gaps.length > lines.length ? [`  ... and ${gaps.length - lines.length} more`] : [];
  return [`Silica: ${gaps.length} open gap(s)`, ...lines, ...more].join("\n");
}
