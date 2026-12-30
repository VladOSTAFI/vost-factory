import type { Command } from "../cli.js";
import { loadConfig } from "../config.js";
import { refused, usageError } from "../errors.js";
import { blockJob } from "../job/blocking.js";
import type { Job } from "../job/schema.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject, type Project } from "../paths.js";
import { collectReviews, describeFinding, ledgerMinor, reviewRound, writeFixBriefs, type ReviewOutcome } from "../reviews.js";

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
  const outcome = await collectReviews(project, job);
  const round = reviewRound(job);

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

export const reviewDoneCommand: Command = {
  usage: "<id>   evaluate the final reviewers' results (exit 0 pass or waiting, 1 changes needed, 4 blocked)",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost review-done <id>");
    const project = await findProject(ctx.cwd);
    const { outcome, job } = await finishReview(project, await resolveJob(project, args[0]!));
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state, outcome })}\n`);
    else ctx.err(`${job.id}: ${outcome.status === "pass" ? "every reviewer passed" : outcome.status}${job.state === "blocked" ? " (blocked; see blocked.md)" : ""}\n`);
    if (job.state === "blocked") return 4;
    return outcome.status === "changes" || outcome.status === "ask-again" ? 1 : 0;
  },
};
