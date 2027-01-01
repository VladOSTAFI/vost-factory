import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { loadConfig } from "../config.js";
import { refused, usageError } from "../errors.js";
import { blockJob } from "../job/blocking.js";
import type { Job } from "../job/schema.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject, type Project } from "../paths.js";
import { collectReviews, describeFinding, ledgerMinor, reviewRound, reviewsDir, selectReviewers, writeFixBriefs, type ReviewerName, type ReviewOutcome } from "../reviews.js";
import { describeDirt, dirtyEntries, moveMisplacedReports } from "../worktreeClean.js";

export type ReviewDone = { outcome: ReviewOutcome; job: Job };

/**
 * Evaluates the reviewers' result files of the current round. All PASS: reviewing -> publishing. Findings:
 * reviewing -> building with the slices to fix recorded in `pendingFixes`; past `maxRounds` (plus the rounds granted
 * by answers) the job is blocked instead and the findings are listed in blocked.md.
 */
export async function finishReview(project: Project, found: Job): Promise<ReviewDone> {
  const job = await resolveJob(project, found.id);
  if (job.state !== "reviewing") throw refused(`job ${job.id} is in state ${job.state}, not reviewing`);
  const { config } = await loadConfig(project);
  const round = reviewRound(job);
  const names = selectReviewers(job);
  const dir = reviewsDir(project, job, round);
  await mkdir(dir, { recursive: true });
  await moveMisplacedReports(project, job, names);
  // once every result is there and before any is evaluated, the worktrees must be clean
  if (names.every((n) => existsSync(join(dir, `${n}.json`)))) {
    const dirt = await dirtyEntries(project, job);
    if (dirt.length > 0) {
      const list = describeDirt(dirt);
      await writeFile(join(dir, "worktree-dirt.md"), `# Files left in the worktrees in round ${round}\n\nThe reviewers of this round (${names.join(", ")}) ran in these worktrees; the CLI does not commit or clean them.\n\n${list}\n`);
      const after = await blockJob(
        project,
        job,
        `The worktrees are not clean after the final review (round ${round}, reviewers ${names.join(", ")}):\n\n${list}\n\nThe list is also in ${join(dir, "worktree-dirt.md")}.`,
        "Remove these files (commit nothing) and answer with `/vost:answer`; the check then runs again.",
      );
      return { outcome: { status: "blocked", reviewer: names.join(", "), problem: "the worktrees are not clean" }, job: after };
    }
  }
  const outcome = await collectReviews(project, job);

  if (outcome.status === "pass") {
    await ledgerMinor(project, job, outcome.minor);
    return { outcome, job: await updateJob(project, job.id, (j) => transition(j, "publishing", { reviewsPass: true })) };
  }
  if (outcome.status === "changes") {
    await ledgerMinor(project, job, outcome.minor);
    if (round >= config.maxRounds + job.extraReviewRounds) {
      const list = outcome.blocking.map(describeFinding).join("\n");
      // answering grants exactly one more round: the same results are evaluated again and go to the fix loop
      const after = await blockJob(
        project,
        job,
        `The final review still has findings after round ${round} (maxRounds is ${config.maxRounds}${job.extraReviewRounds ? `, plus ${job.extraReviewRounds} granted` : ""}):\n\n${list}`,
        "Answering with /vost:answer grants exactly one more round: these findings go to the fix agents together with your answer (say which to fix and how, or which to leave), then the reviewers run again. Or cancel the job.",
        { extraReviewRounds: job.extraReviewRounds + 1 },
      );
      return { outcome, job: after };
    }
    const slices = await writeFixBriefs(project, job, round, outcome.blocking);
    const after = await updateJob(project, job.id, (j) => ({ ...transition(j, "building", { roundsLeft: true }), pendingFixes: slices }));
    return { outcome, job: after };
  }
  return { outcome, job: await resolveJob(project, job.id) };
}

/**
 * `review-done <id> --reviewer <name>`, run when that reviewer's agent has finished. Not reviewing, or not a reviewer
 * of this round: "ignored" (nothing happens). Moves a misplaced report. A missing result file is asked for once
 * ("retry", the marker is the one collectReviews uses for invalid files), the second time the job is "blocked".
 * Otherwise it goes on as plain review-done.
 */
export async function finishReviewer(project: Project, found: Job, name: string): Promise<"ignored" | "retry" | "blocked" | ReviewDone> {
  const job = await resolveJob(project, found.id);
  if (job.state !== "reviewing" || !(selectReviewers(job) as string[]).includes(name)) return "ignored";
  await moveMisplacedReports(project, job, [name as ReviewerName]);
  const dir = reviewsDir(project, job, reviewRound(job));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) {
    const retry = join(dir, `${name}.retry`);
    if (existsSync(retry)) {
      await rm(retry, { force: true });
      await blockJob(project, job, `${name} finished without a result file twice in round ${reviewRound(job)} (expected ${file}).`, "Look at the reviewer's files in the reviews folder of the job, then answer with /vost:answer to run the review again.");
      return "blocked";
    }
    await writeFile(retry, "1\n");
    await writeFile(join(dir, `${name}.feedback.md`), `# You left no result\n\nThere is no result file at ${file}.\n\nWrite it there (and only there, never in the worktree), in the agreed shape.\n`);
    return "retry";
  }
  return finishReview(project, job);
}

export const reviewDoneCommand: Command = {
  usage: "<id> [--reviewer <name>]   evaluate the final reviewers' results (exit 0 pass or waiting, 1 changes needed, 4 blocked)",
  async run(args, ctx) {
    const usage = "usage: vost review-done <id> [--reviewer <name>]";
    const reviewerAt = args.indexOf("--reviewer");
    if (reviewerAt !== -1 && (args.length !== 3 || reviewerAt !== 1 || !args[2])) throw usageError(usage);
    if (reviewerAt === -1 && args.length !== 1) throw usageError(usage);
    const project = await findProject(ctx.cwd);
    let result: ReviewDone;
    if (reviewerAt === -1) result = await finishReview(project, await resolveJob(project, args[0]!));
    else {
      const r = await finishReviewer(project, await resolveJob(project, args[0]!), args[2]!);
      if (r === "ignored" || r === "retry" || r === "blocked") {
        const job = await resolveJob(project, args[0]!);
        if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state, outcome: r })}\n`);
        else ctx.err(`${job.id}: ${r === "ignored" ? `nothing to do for ${args[2]}` : r === "retry" ? `${args[2]} left no result file, asked again` : `${args[2]} left no result file twice (blocked; see blocked.md)`}\n`);
        return r === "ignored" ? 0 : r === "retry" ? 1 : 4;
      }
      result = r;
    }
    const { outcome, job } = result;
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state, outcome })}\n`);
    else ctx.err(`${job.id}: ${outcome.status === "pass" ? "every reviewer passed" : outcome.status}${job.state === "blocked" ? " (blocked; see blocked.md)" : ""}\n`);
    if (job.state === "blocked") return 4;
    return outcome.status === "changes" || outcome.status === "ask-again" ? 1 : 0;
  },
};
