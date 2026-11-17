// The `recipe` writer: the change as data. A client that has its own forge tools performs the
// steps; Silica touches nothing.

import type { RecipeOp, WriteOutcome, WriteRequest, Writer } from "@castellotti/core";

export interface RecipeOptions {
  /** The branch the pull request targets. */
  base: string;
  /** Where the bundle sits in its repository, with a trailing `/`; empty at the root. */
  pathPrefix?: string;
}

/** The ordered steps for a request. */
export function recipeOf(req: WriteRequest, options: RecipeOptions): RecipeOp[] {
  const prefix = options.pathPrefix ?? "";
  return [
    { op: "create_branch", branch: req.branch, from: options.base },
    ...req.edits.map(
      (edit): RecipeOp => ({
        op: "create_or_update_file",
        branch: req.branch,
        path: `${prefix}${edit.path}`,
        content: edit.next,
        message: req.commitMessage,
      }),
    ),
    {
      op: "create_pull_request",
      head: req.branch,
      base: options.base,
      title: req.title,
      body: req.body,
    },
  ];
}

/** A short readable description of the steps (file contents are not repeated). */
export function previewOf(ops: readonly RecipeOp[]): string {
  return ops.map((op, i) => `${i + 1}. ${describe(op)}`).join("\n");
}

function describe(op: RecipeOp): string {
  if (op.op === "create_branch") return `Create branch ${op.branch} from ${op.from}.`;
  if (op.op === "create_pull_request") {
    return `Open a pull request from ${op.head} into ${op.base}: ${op.title}`;
  }
  return `On ${op.branch}, write ${op.path} (${op.content.length} characters).`;
}

export function recipeWriter(options: RecipeOptions): Writer {
  return {
    kind: "recipe",
    async propose(req): Promise<WriteOutcome> {
      const recipe = recipeOf(req, options);
      return {
        status: "recipe",
        branch: req.branch,
        detail: `Make this change with your own tools:\n${previewOf(recipe)}`,
        recipe,
      };
    },
  };
}

/** The writer of a store that cannot be written to for a reason the user can fix. */
export function unavailable(reason: string): Writer {
  return {
    kind: "disabled",
    async propose(req): Promise<WriteOutcome> {
      return { status: "disabled", branch: req.branch, detail: reason };
    },
  };
}
