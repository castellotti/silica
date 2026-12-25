// A real Pi session (Pi's SDK) with the extension loaded and a model that is a scripted fake: it
// makes the calls it is told to, and what it is given back is read from the session's transcript.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, vi } from "vitest";
import { fixtureCopy } from "../../cli/test/helpers.ts";
import { git } from "../../runtime/test/repos.ts";
import { createSilicaExtension } from "../src/index.ts";

let root: string;
const roots: string[] = [];
export const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  // A lookup's gap is written in the background and the engine settles it as the session ends, so
  // the state directory may still be filling for a moment.
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

export interface Harness {
  session: AgentSession;
  /** What each tool call answered, in order, as the model was given it. */
  results(): Array<{ tool: string; text: string; isError: boolean }>;
  /** What `/silica` and the like showed the user. */
  notes: string[];
  /** The agent directory, and the project folder the session works in. */
  agentDir: string;
  root: string;
  store: string;
  /** How many times the model was asked. */
  modelCalls(): number;
  /** The text of each confirmation dialog the person was shown. */
  dialogs: string[];
  /** The branches Silica pushed to the store's remote (only with the `git` option). */
  pushed(): string;
}

/**
 * A Pi session with the extension and a model that makes the given calls, one per turn, and then
 * says it is done.
 */
export async function start(
  calls: Array<[string, Parameters<typeof fauxToolCall>[1]] | string>,
  options: {
    mode?: string;
    settings?: object;
    trusted?: boolean;
    project?: object;
    /** Load this built extension file instead of the source. */
    extensionPath?: string;
    /**
     * A git store with a remote, writing locally and asking first, whose source has moved since
     * the fact was written, so a lookup proposes a repair.
     */
    git?: boolean;
    /** The person's answer to a confirmation; `none`: Pi has no UI to ask in. Default: yes. */
    ui?: "yes" | "no" | "none";
    /** Point Pi's agent directory at the harness's through the environment, as Pi reads it. */
    env?: boolean;
    /** More of the deployment file, after the stores. */
    deployment?: string;
    /** The store takes a person's word and credits contributors. */
    teach?: boolean;
  } = {},
): Promise<Harness> {
  const fixture = await fixtureCopy("silica-pi-");
  root = fixture.root;
  roots.push(root);
  const { store } = fixture;
  const config = join(store, ".silica/config.yaml");
  await writeFile(
    config,
    (await readFile(config, "utf8")).replace(
      "mode: disabled",
      `mode: ${options.mode ?? "disabled"}`,
    ),
  );
  if (options.teach) {
    await writeFile(
      config,
      (await readFile(config, "utf8"))
        .replace("allowAttestedSubmissions: false", "allowAttestedSubmissions: true")
        .replace("attribution: none", "attribution: credit"),
    );
  }
  let pushed = () => "";
  if (options.git) {
    await writeFile(
      config,
      (await readFile(config, "utf8"))
        .replace("mode: disabled", "mode: local")
        .replace("confirm: never", "confirm: interactive"),
    );
    const readme = join(store, "snapshots", "service-a", "README.markdown");
    await writeFile(
      readme,
      (await readFile(readme, "utf8")).replace("npm run build\n", "npm run build:prod\n"),
    );
    const remote = join(root, "remote.git");
    git(store, "init", "-q");
    git(store, "add", "-A");
    git(store, "commit", "-q", "-m", "base");
    git(store, "clone", "-q", "--bare", store, remote);
    git(store, "remote", "add", "origin", remote);
    git(store, "fetch", "-q", "origin");
    pushed = () => git(remote, "branch", "--list", "silica/*");
  }
  await writeFile(
    join(root, "silica.config.yaml"),
    `stores:\n  - { id: main, path: store }\nstate: state\n${options.deployment ?? ""}`,
  );
  // Outside the project, so that nothing found by walking up from it belongs to the other.
  const agentDir = await mkdtemp(join(tmpdir(), "silica-pi-agent-"));
  roots.push(agentDir);
  await writeFile(
    join(agentDir, "silica.json"),
    JSON.stringify(options.settings ?? { config: "<deployment>" }).replace(
      "<deployment>",
      join(root, "silica.config.yaml"),
    ),
  );
  if (options.project !== undefined) {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "silica.json"), JSON.stringify(options.project));
  }

  if (options.env) vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

  const faux = fauxProvider();
  faux.setResponses([
    ...calls.map((call, i) =>
      typeof call === "string"
        ? fauxAssistantMessage(call)
        : fauxAssistantMessage(fauxToolCall(call[0], call[1], { id: `call-${i}` }), {
            stopReason: "toolUse",
          }),
    ),
    fauxAssistantMessage("Done."),
  ]);
  const model = faux.getModel();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: join(root, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(model.provider, "not-a-key");

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    ...(options.extensionPath !== undefined
      ? { additionalExtensionPaths: [options.extensionPath] }
      : {
          extensionFactories: [
            createSilicaExtension({
              agentDir,
              env: { SILICA_STATE_DIR: join(root, "state"), SILICA_HOME: join(root, "home") },
            }),
          ],
        }),
  });
  await loader.reload();
  // The trust of the project is the settings manager's; an SDK session starts out trusting it.
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  settingsManager.setProjectTrusted(options.trusted ?? false);
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    model,
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
    settingsManager,
  });
  const notes: string[] = [];
  const dialogs: string[] = [];
  const ui = {
    notify: (message: string) => notes.push(message),
    confirm: async (_title: string, message: string) => {
      dialogs.push(message);
      return options.ui !== "no";
    },
  } as unknown as ExtensionUIContext;
  await session.bindExtensions(options.ui === "none" ? {} : { uiContext: ui });
  closers.push(async () => session.dispose());

  return {
    session,
    notes,
    dialogs,
    pushed,
    modelCalls: () => faux.state.callCount,
    root,
    agentDir,
    store,
    results() {
      return session.messages.flatMap((m) =>
        m.role === "toolResult"
          ? [
              {
                tool: m.toolName,
                isError: m.isError,
                text: m.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
              },
            ]
          : [],
      );
    },
  };
}
