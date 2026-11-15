// The review runners: the manual one (`silica review <pr>`) and the reviewer process
// (`silica review --watch`). Both run `verify-pr` on a pull request's head revision, publish the
// report as a comment, a commit status and a label, and merge only what is fit to merge.

import type { Clock } from "@silica/core";
import { runGit } from "@silica/writers";
import { type ForgeClient, LABELS, type PullRequest } from "./forge.ts";
import { ownRepoMatcher } from "./own.ts";
import { type PrReport, renderMarkdown } from "./report.ts";
import { verifyPr } from "./verify-pr.ts";

/** Branches Silica proposes; the reviewer looks at these only. */
export const BRANCH_PREFIX = "silica/";

export interface ReviewOptions {
  /** A local clone of the store repository, where the revisions are fetched. */
  repo: string;
  forge: ForgeClient;
  prefix?: string;
  store?: string;
  clock?: Clock;
  /** Publish the report: comment, status and label. */
  post?: boolean;
  approve?: boolean;
  merge?: boolean;
  /** Merge a change that failed or needs a person anyway; the reason is written to the PR. */
  override?: string;
  /** `write.automerge` of the store: `never` stops any merge of an eligible change by a runner. */
  automerge?: "derived-only" | "never";
}

export interface ReviewResult {
  pr: PullRequest;
  report: PrReport;
  posted: boolean;
  approved: boolean;
  merged: boolean;
  /** Why a requested merge or approval did not happen. */
  refused?: string;
}

function marker(head: string): string {
  return `<!-- silica:verify-pr head=${head} -->`;
}

/** The leading part of the marker, for finding the report of any head. */
const MARKER_START = "<!-- silica:verify-pr";

async function fetchRevisions(o: ReviewOptions, pr: PullRequest): Promise<void> {
  for (const sha of [pr.baseSha, pr.headSha]) {
    const r = await runGit(["fetch", "--quiet", o.forge.remote, sha], {
      cwd: o.repo,
      timeoutMs: 120_000,
    });
    if (!r.ok) throw new Error(`could not fetch ${sha.slice(0, 12)}: ${r.error}`);
  }
}

async function check(o: ReviewOptions, pr: PullRequest): Promise<PrReport> {
  await fetchRevisions(o, pr);
  const base = await runGit(["merge-base", pr.baseSha, pr.headSha], {
    cwd: o.repo,
    timeoutMs: 30_000,
  });
  return verifyPr({
    repo: o.repo,
    base: base.ok && base.stdout !== "" ? base.stdout : pr.baseSha,
    head: pr.headSha,
    ownRepo: ownRepoMatcher(o.forge.remote),
    ...(o.prefix !== undefined ? { prefix: o.prefix } : {}),
    ...(o.store !== undefined ? { store: o.store } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
  });
}

async function publish(o: ReviewOptions, pr: PullRequest, report: PrReport): Promise<void> {
  const body = renderMarkdown(report);
  await o.forge.comment(pr.number, marker(pr.headSha), body);
  // Green means fit to merge unread; a change a person must read stays pending.
  await o.forge.status(
    pr.headSha,
    !report.ok ? "failure" : report.automergeEligible ? "success" : "pending",
    report.ok
      ? report.automergeEligible
        ? "re-derived from sources; fit to merge"
        : "passed; a person must read the rest"
      : "a changed fact does not match its source",
  );
  await o.forge.setLabel(pr.number, report.label, LABELS);
}

/** Runs the check on one pull request and does what was asked with the result. */
export async function reviewPr(o: ReviewOptions, number: number): Promise<ReviewResult> {
  const pr = await o.forge.getPr(number);
  if (pr.fromFork === true && (o.post || o.merge || o.approve)) {
    throw new Error("the branch is from a fork; it is not reviewed or merged by a runner");
  }
  const report = await check(o, pr);
  const result: ReviewResult = { pr, report, posted: false, approved: false, merged: false };
  if (o.post) {
    await publish(o, pr, report);
    result.posted = true;
  }
  if (o.approve) {
    if (!report.ok) result.refused = "the check failed, so the pull request is not approved";
    else {
      await o.forge.approve(number, "Silica check passed. Approved by the person who ran it.");
      result.approved = true;
    }
  }
  if (o.merge) {
    const fit = report.ok && report.automergeEligible;
    if (!fit && o.override === undefined) {
      result.refused = report.ok
        ? "the change is not fit for an automatic merge (it needs a person); pass --override with a reason to merge anyway"
        : "the check failed; pass --override with a reason to merge anyway";
    } else if (pr.state !== "open") {
      result.refused = `the pull request is ${pr.state}`;
    } else {
      if (!fit && o.override !== undefined) {
        // The reason goes on the pull request before anything is merged.
        await o.forge.comment(
          number,
          `<!-- silica:override head=${pr.headSha} -->`,
          `Merged over the check (${report.ok ? "needs a person" : "failed"}). Reason given: ${o.override}`,
        );
      }
      const merged = await o.forge.merge(number, pr.headSha);
      if (merged.ok) result.merged = true;
      else result.refused = `the forge refused the merge: ${merged.reason}`;
    }
  }
  return result;
}

export interface WatchOptions extends ReviewOptions {
  /** One pass only (for tests and cron). */
  once?: boolean;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called after each pull request is handled. */
  onResult?: (r: ReviewResult) => void;
  onError?: (number: number, e: unknown) => void;
  signal?: AbortSignal;
}

/**
 * The reviewer process: for each open `silica/*` pull request whose head has no report yet, runs
 * the check, publishes it, and merges a change that is fit to merge when the store and `merge`
 * allow it. Idempotent per head commit: a head already reported is left alone.
 */
export async function watch(o: WatchOptions): Promise<void> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  do {
    const open = await o.forge.listOpen(BRANCH_PREFIX);
    for (const pr of open) {
      if (o.signal?.aborted) return;
      try {
        if (pr.fromFork === true) continue;
        if (await o.forge.hasComment(pr.number, marker(pr.headSha))) continue;
        const result = await reviewPr(
          {
            ...o,
            post: true,
            // The reviewer merges only what is fit, and never over a failed check.
            merge: o.merge === true && o.automerge !== "never",
            approve: false,
          },
          pr.number,
        );
        o.onResult?.(result);
      } catch (e) {
        o.onError?.(pr.number, e);
      }
    }
    if (o.once) return;
    await sleep(o.intervalMs ?? 60_000);
  } while (!o.signal?.aborted);
}

export { MARKER_START };
