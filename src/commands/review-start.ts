import type { Command } from "../cli.js";
import { loadConfig } from "../config.js";
import { refused, usageError } from "../errors.js";
import { gateValid } from "../gate.js";
import type { Job } from "../job/schema.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject, type Project } from "../paths.js";
import { needsRestack } from "../restack.js";

/** building -> reviewing, only when no fix is pending, the stack is consistent and every slice has a valid gate PASS. */
export async function startReview(project: Project, found: Job): Promise<Job> {
  const job = await resolveJob(project, found.id);
  if (job.state !== "building") throw refused(`job ${job.id} is in state ${job.state}, not building`);
  const { sha256, gateSha256 } = await loadConfig(project);
  const stale = job.slices.filter((s) => s.state !== "merged").filter((s) => s.state !== "passed" || !gateValid(s, gateSha256, sha256)).map((s) => s.n);
  if (stale.length > 0) throw refused(`no review starts while slice(s) ${stale.join(", ")} have no valid gate PASS for their current commit (stale or not gated)`);
  if (job.pendingFixes.length > 0) throw refused(`slice(s) ${job.pendingFixes.join(", ")} still have review findings to fix`);
  const lower = needsRestack(job);
  if (lower !== null) throw refused(`slices above slice ${lower} must be restacked first`);
  return updateJob(project, job.id, (j) => transition(j, "reviewing", { allGatesPass: true }));
}

export const reviewStartCommand: Command = {
  usage: "<id>   move a job whose slices all passed the gate to the final review",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost review-start <id>");
    const project = await findProject(ctx.cwd);
    const job = await startReview(project, await resolveJob(project, args[0]!));
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state })}\n`);
    else ctx.err(`${job.id}: reviewing\n`);
    return 0;
  },
};
