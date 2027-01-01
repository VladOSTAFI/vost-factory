import { existsSync } from "node:fs";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { baseCommit, git } from "./base.js";
import { loadConfig } from "./config.js";
import { blocked, refused } from "./errors.js";
import { gitOut } from "./git.js";
import { blockJob } from "./job/blocking.js";
import type { Job } from "./job/schema.js";
import { jobDir, resolveJob, updateJob } from "./job/store.js";
import { transition } from "./job/transitions.js";
import type { Project } from "./paths.js";
import { refreshJob, type RefreshResult } from "./refresh.js";
import { describeFinding, openSlices, readReview, reviewsDir, writeFixBriefs } from "./reviews.js";
import { describeDirt, dirtyEntries } from "./worktreeClean.js";
import { StackError, syncStack, type StackOpts } from "./stack.js";
import { ensureWorktree, worktreePath } from "./worktrees.js";

export const feedbackFile = (project: Project, job: Job, k: number, ext: "md" | "json" | "feedback.md" = "md") => join(jobDir(project, job.id), `feedback-${k}.${ext}`);

/**
 * After the lowest PRs were squash-merged the slices above still carry the merged slice's commits. They are
 * rebased onto the base (`git rebase --onto <base> <merged head>`), bottom first, each one onto the new tip
 * of the one below. On a conflict every branch goes back to where it was and the user is told. Then the heads
 * and parents of the open slices are recorded and the ones that moved are marked stale (gated again).
 */
export async function rebaseOpenOntoBase(project: Project, job: Job, context: "feedback" | "build" = "feedback"): Promise<Job> {
  const retry = context === "feedback" ? "then send the feedback again" : "then answer with /vost:answer to continue";
  const open = openSlices(job);
  const lowest = open[0];
  if (!lowest) return job;
  const mergedBelow = job.slices.filter((s) => s.state === "merged" && s.n < lowest.n && s.headCommit !== null).sort((a, b) => b.n - a.n)[0];
  const { config } = await loadConfig(project);
  const dirs = new Map<number, string>();
  for (const s of open) dirs.set(s.n, await ensureWorktree(project, job, s.n));
  const head = async (n: number) => (await gitOut(dirs.get(n)!, ["rev-parse", "HEAD"])) ?? "";

  if (mergedBelow) {
    const base = await baseCommit(project, config.remote, job.base);
    const oldBase = mergedBelow.headCommit!;
    const underLowest = (await git(project, ["merge-base", "--is-ancestor", oldBase, await head(lowest.n)], dirs.get(lowest.n)!)).code === 0;
    if (underLowest) {
      const dirty = [];
      for (const s of open) if (await gitOut(dirs.get(s.n)!, ["status", "--porcelain"])) dirty.push(s.n);
      if (dirty.length > 0) throw refused(`slice(s) ${dirty.join(", ")} have uncommitted changes; commit or discard them${context === "feedback" ? " before sending feedback" : " so the open slices can move onto the base"}`);
      const tips = new Map<number, string>();
      for (const s of open) tips.set(s.n, await head(s.n));
      let newBase = base;
      let oldTip = oldBase;
      const done: number[] = [];
      for (const s of open) {
        const r = await git(project, ["rebase", "--onto", newBase, oldTip], dirs.get(s.n)!);
        if (r.code !== 0) {
          await git(project, ["rebase", "--abort"], dirs.get(s.n)!);
          for (const n of done) await git(project, ["reset", "--hard", tips.get(n)!], dirs.get(n)!);
          throw blocked(
            `squash-merged slice ${mergedBelow.n} conflicts with slice ${s.n} (${s.branch}) when rebasing onto ${job.base}; every branch is back where it was. Rebase ${s.branch} onto ${job.base} by hand (git rebase --onto ${job.base} ${oldTip.slice(0, 10)}), ${retry}.`,
          );
        }
        done.push(s.n);
        oldTip = tips.get(s.n)!;
        newBase = await head(s.n);
      }
    }
  }

  const heads = new Map<number, string>();
  for (const s of open) heads.set(s.n, await head(s.n));
  const parents = new Map<number, string>();
  for (const [i, s] of open.entries()) {
    const lower = open[i - 1];
    if (lower) parents.set(s.n, heads.get(lower.n)!);
    else if (mergedBelow) parents.set(s.n, (await gitOut(project.root, ["merge-base", await baseCommit(project, config.remote, job.base), heads.get(s.n)!])) ?? s.parentCommit ?? "");
    else parents.set(s.n, s.parentCommit ?? "");
  }
  return updateJob(project, job.id, (j) => ({
    ...j,
    slices: j.slices.map((s) => {
      if (!heads.has(s.n)) return s;
      const moved = s.headCommit !== heads.get(s.n) || s.parentCommit !== parents.get(s.n);
      return moved ? { ...s, headCommit: heads.get(s.n)!, parentCommit: parents.get(s.n)!, attempt: 0, state: "stale" as const } : s;
    }),
  }));
}

/**
 * True while a building job still has to move its open slices onto the base: a merged slice below the lowest open
 * one whose head is still under the lowest open slice's tip (local git only, no fetch). False once rebased.
 */
export async function needsBaseRebase(project: Project, job: Job): Promise<boolean> {
  const lowest = openSlices(job)[0];
  if (!lowest) return false;
  const mergedBelow = job.slices.filter((s) => s.state === "merged" && s.n < lowest.n && s.headCommit !== null).sort((a, b) => b.n - a.n)[0];
  if (!mergedBelow) return false;
  const tip = await gitOut(project.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${lowest.branch}`]);
  if (!tip) return false;
  return (await git(project, ["merge-base", "--is-ancestor", mergedBelow.headCommit!, tip])).code === 0;
}

/** The open slices whose worktree has uncommitted changes. */
export async function dirtyOpenSlices(project: Project, job: Job): Promise<number[]> {
  const out: number[] = [];
  for (const s of openSlices(job)) {
    const dir = worktreePath(project, s);
    if (existsSync(dir) && (await gitOut(dir, ["status", "--porcelain"]))) out.push(s.n);
  }
  return out;
}

export type FeedbackResult = { job: Job; k: number; refresh: RefreshResult; routedTo: number | null };

/**
 * The first half of /vost:feedback. Refreshes from GitHub (a job finished locally has no PRs: no refresh, no stack sync), refuses when nothing is open, saves the text as
 * feedback-<k>.md, syncs the stack, rebases the open slices onto the base when lower PRs were squash-merged, and
 * moves the job back to `building` with the round counter restarted. `reviewer-code` then turns the text into
 * findings (`vost feedback-done`), the fix loop runs and publish updates the same PRs.
 */
export async function startFeedback(project: Project, found: Job, text: string, about: number | null = null, opts: StackOpts = {}): Promise<FeedbackResult> {
  const current = await resolveJob(project, found.id);
  // a job finished locally has no PRs: nothing to read from GitHub and no stack to sync
  const local = current.state === "done" && current.publishedLocally;
  const refreshed: RefreshResult = local ? { job: current, warnings: [], closed: [], merged: [], removed: [], kept: [] } : await refreshJob(project, current, opts);
  const job = refreshed.job;
  if (!local) {
    if (job.state === "done" || (job.slices.length > 0 && job.slices.every((s) => s.state === "merged"))) {
      throw refused(`every PR of job ${job.id} is merged, so there is nothing left to change; create a new job for the follow-up work (/vost:new)`);
    }
    if (job.state !== "pr_review") throw refused(`job ${job.id} is in state ${job.state}; feedback applies to a job whose PRs are open (pr_review) or that finished locally (done)`);
  }
  const open = openSlices(job);
  let routedTo: number | null = null;
  if (about !== null) {
    const s = job.slices.find((x) => x.n === about);
    if (!s) throw refused(`job ${job.id} has no slice ${about}`);
    if (s.state === "merged") routedTo = open[0]!.n;
  }
  const k = job.feedbackCycle + 1;
  const note = about === null ? "" : routedTo === null ? `About slice ${about}.\n\n` : `About slice ${about}, which is already merged: its code is in ${job.base} now, so the change belongs to slice ${routedTo}, the lowest open slice.\n\n`;
  await mkdir(jobDir(project, job.id), { recursive: true });
  await writeFile(feedbackFile(project, job, k), `# Feedback ${k}\n\n${note}${text}\n`);

  if (!local) {
    // a failed sync (network, API, locked stack) keeps the job in pr_review; feedback-<k>.md stays and is overwritten by the retry
    const sync = await syncStack(project, job, opts).catch((e: unknown) => {
      if (e instanceof StackError) throw blocked(`gh stack sync failed: ${e.message}. Nothing changed; check the connection and the stack (gh stack view), then send the feedback again`);
      throw e;
    });
    if (sync.status === "conflict") {
      throw blocked(`gh stack sync stopped on a conflict (the rebase was aborted); resolve it in the worktrees of ${job.id} by hand, then send the feedback again`);
    }
    if (sync.status === "diverged") {
      throw blocked(`the local and remote stacks of ${job.id} have diverged (gh stack sync changed nothing); fix the branches by hand (compare each branch with its remote), then send the feedback again`);
    }
  }
  await rebaseOpenOntoBase(project, job);

  const after = await updateJob(project, job.id, (j) => {
    if (j.state !== (local ? "done" : "pr_review")) throw refused(`job ${j.id} changed to ${j.state} meanwhile`);
    return { ...transition(j, "building", { localFeedback: local }), round: 0, extraReviewRounds: 0, feedbackCycle: k, pendingFeedback: true, pendingFixes: [], slices: j.slices.map((s) => (s.state === "merged" ? s : { ...s, attempt: 0 })) };
  });
  await appendFile(join(jobDir(project, job.id), "ledger.md"), `\n## Feedback ${k}\n\nThe user sent feedback ${local ? "after the job finished locally" : "after the PRs were opened"}: ${join(jobDir(project, job.id), `feedback-${k}.md`)}\n`);
  return { job: after, k, refresh: refreshed, routedTo };
}

export type FeedbackDone = { status: "ask-again" | "fix" | "blocked"; job: Job; slices: number[] };

/**
 * The second half: reads `feedback-<k>.json` (the reviewer's findings, same shape as a review result), writes a
 * fix brief for every slice named and records those slices in `pendingFixes`. Every finding is to be fixed,
 * whatever its severity. A missing or invalid file is asked for again once (one shared `feedback-<k>.retry` marker;
 * this runs when the reviewer has finished); a second one, or no finding at all, blocks. Dirt in a worktree blocks
 * before any fix brief is written: the fix agent that runs next commits everything.
 */
export async function finishFeedback(project: Project, found: Job): Promise<FeedbackDone> {
  const job = await resolveJob(project, found.id);
  if (job.state !== "building" || !job.pendingFeedback) throw refused(`job ${job.id} has no feedback waiting to be turned into findings`);
  const k = job.feedbackCycle;
  const file = feedbackFile(project, job, k, "json");
  const retry = join(jobDir(project, job.id), `feedback-${k}.retry`);
  if (!existsSync(file)) {
    if (existsSync(retry)) {
      await rm(retry, { force: true });
      const after = await blockJob(project, job, `The reviewer finished without a result file for feedback ${k} twice (expected ${file}).`, "Look at the job folder, then answer with /vost:answer to run it again.");
      return { status: "blocked", job: after, slices: [] };
    }
    await writeFile(retry, "1\n");
    await writeFile(feedbackFile(project, job, k, "feedback.md"), `# You left no result\n\nThere is no result file at ${file}.\n\nWrite it there (and only there, never in the worktree), in the agreed shape.\n`);
    return { status: "ask-again", job, slices: [] };
  }
  const result = await readReview(file, job);
  if ("problem" in result) {
    await rm(file, { force: true });
    if (existsSync(retry)) {
      await rm(retry, { force: true });
      const after = await blockJob(project, job, `The reviewer returned an invalid result for feedback ${k} twice: ${result.problem}.`, "Look at the job folder, then answer with /vost:answer to run it again.");
      return { status: "blocked", job: after, slices: [] };
    }
    await writeFile(retry, "1\n");
    await writeFile(feedbackFile(project, job, k, "feedback.md"), `# Your result was refused\n\n${result.problem}.\n\nWrite feedback-${k}.json again in the agreed shape.\n`);
    return { status: "ask-again", job, slices: [] };
  }
  await rm(retry, { force: true });
  const open = new Set(openSlices(job).map((s) => s.n));
  const findings = result.review.findings.filter((f) => open.has(f.slice));
  if (findings.length === 0) {
    await rm(file, { force: true });
    const after = await blockJob(
      project,
      job,
      `The reviewer found nothing to change for feedback ${k} (${feedbackFile(project, job, k)}).`,
      "Answer with /vost:answer to say what should change, or cancel the job.",
    );
    return { status: "blocked", job: after, slices: [] };
  }
  const dirt = await dirtyEntries(project, job);
  if (dirt.length > 0) {
    const after = await blockJob(
      project,
      job,
      `The worktrees are not clean after the feedback review (feedback ${k}):\n\n${describeDirt(dirt)}`,
      "Remove these files (commit nothing) and answer with `/vost:answer`; the check then runs again.",
    );
    return { status: "blocked", job: after, slices: [] };
  }
  await mkdir(reviewsDir(project, job, job.round), { recursive: true });
  const slices = await writeFixBriefs(project, job, job.round, findings);
  const after = await updateJob(project, job.id, (j) => ({ ...j, pendingFeedback: false, pendingFixes: slices }));
  await appendFile(join(jobDir(project, job.id), "ledger.md"), `\n## Feedback ${k}: findings\n\n${findings.map(describeFinding).join("\n")}\n`);
  return { status: "fix", job: after, slices };
}

