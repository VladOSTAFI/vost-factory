import { join } from "node:path";
import type { Job } from "../job/schema.js";
import { jobDir } from "../job/store.js";
import type { NextEnv } from "../next.js";
import { openSlices, reviewRound, reviewsDir, type ReviewerName } from "../reviews.js";
import { worktreePath } from "../worktrees.js";
import { promptHeader } from "./stage.js";

/** The prompt of a final reviewer; it starts with the four fixed lines, pointed at the top of the stack. */
export function reviewerPrompt(env: NextEnv, job: Job, name: ReviewerName): string {
  const dir = jobDir(env.project, job.id);
  const round = reviewRound(job);
  const rdir = reviewsDir(env.project, job, round);
  const ordered = openSlices(job);
  const top = ordered.at(-1)!;
  const merged = job.slices.filter((s) => s.state === "merged").map((s) => s.n);
  return [
    ...promptHeader(env.project, job, top, `whole stack, ${ordered.length} slice(s)`, "final-review", round),
    `Round: ${round}`,
    `Base branch: ${job.base}`,
    `Design: ${join(dir, "design.md")}`,
    `Plan: ${join(dir, "plan.md")}`,
    `Ledger: ${join(dir, "ledger.md")}`,
    ...(merged.length > 0 ? [`Slice(s) ${merged.join(", ")} are already merged into the base: review only the slices below.`] : []),
    "Slices, bottom first:",
    ...ordered.map((s) => `- ${s.n}: ${s.title}; branch ${s.branch}; worktree ${worktreePath(env.project, s)}; commits ${s.parentCommit ?? "?"}..${s.headCommit ?? "?"}${s.surfaces.length ? `; surfaces ${s.surfaces.join(", ")}` : ""}`),
    `Result file: ${join(rdir, `${name}.json`)}`,
    `Readable report: ${join(rdir, `${name}.md`)}`,
    `If ${join(rdir, `${name}.feedback.md`)} exists, your last result was refused for the reason it gives: read it first and write the result file again.`,
    `If ${join(rdir, `${name}.json`)} already exists and is valid, do nothing more and return its verdict.`,
    "Write your result and report only to the absolute paths above, never in the worktree.",
  ].join("\n");
}

/** The prompt of a reviewer that reruns in an incremental round: the full prompt plus the fix diff and its previous result. */
export function incrementalReviewerPrompt(env: NextEnv, job: Job, name: ReviewerName, previousResult: string, changes: { slice: number; from: string; to: string }[]): string {
  return [
    reviewerPrompt(env, job, name),
    `Previous result: ${previousResult}`,
    ...(changes.length > 0 ? changes.map((c) => `Fix diff slice ${c.slice}: ${c.from}..${c.to}`) : ["No slice changed since the previous review."]),
    "This is a repeat review: first review the fix diff (git diff <from> <to> per slice above) and the findings of your previous result, and check each earlier finding is resolved. Read the rest of the stack only where the fix reaches.",
  ].join("\n");
}
