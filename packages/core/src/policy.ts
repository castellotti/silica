// The per-store write policy (C.9): what `write.*` means for the shell that is running. A pure
// function; the shells supply their defaults and whether a person can be asked.

import type { Attribution, Automerge, Confirm, StoreConfig, WriteMode } from "./config.ts";
import type { Deadline, WriteOutcome, WriteRequest, Writer } from "./ports.ts";

/** What is running Silica. `server` is a network deployment; the others have a person present. */
export const SHELLS = ["server", "cli", "claude-code", "pi"] as const;
export type Shell = (typeof SHELLS)[number];

export interface WritePolicy {
  mode: WriteMode;
  attribution: Attribution;
  confirm: Confirm;
  automerge: Automerge;
  /** Whether a change may be written now, and if not, why. */
  allowed: boolean;
  reason?: string;
}

/**
 * Applies the shell's defaults to the store's settings: a server writes as a bot and never asks; a
 * shell with a person writes with that person's credentials and asks first. `confirm: interactive`
 * without a way to ask means nothing is written.
 */
export function resolvePolicy(
  write: StoreConfig["write"],
  shell: Shell,
  canAsk: boolean,
): WritePolicy {
  const mode = write.mode ?? (shell === "server" ? "bot" : "local");
  const confirm = write.confirm ?? (shell === "server" ? "never" : "interactive");
  const base = { mode, attribution: write.attribution, confirm, automerge: write.automerge };
  if (mode === "disabled") {
    return { ...base, allowed: false, reason: "Writing to the store is not enabled." };
  }
  if (confirm === "interactive" && !canAsk) {
    return {
      ...base,
      allowed: false,
      reason: "Changing the store needs your confirmation, and there is no way to ask here.",
    };
  }
  return { ...base, allowed: true };
}

/** Shows the change and returns whether to go on. */
export type Confirmer = (req: WriteRequest) => Promise<boolean>;

/**
 * The writer under the policy: a change the policy does not allow, or that the person declines, is
 * reported as `disabled` and nothing is written.
 */
export function governed(writer: Writer, policy: WritePolicy, confirm?: Confirmer): Writer {
  return {
    kind: policy.allowed ? writer.kind : "disabled",
    async propose(req: WriteRequest, deadline: Deadline): Promise<WriteOutcome> {
      if (!policy.allowed) {
        return { status: "disabled", branch: req.branch, detail: policy.reason ?? "Not allowed." };
      }
      if (policy.confirm === "interactive") {
        const yes = confirm ? await confirm(req) : false;
        if (!yes) {
          return {
            status: "disabled",
            branch: req.branch,
            detail: `The change "${req.title}" was not confirmed, so the store was not updated.`,
          };
        }
      }
      return writer.propose(req, deadline);
    },
  };
}
