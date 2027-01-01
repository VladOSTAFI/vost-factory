import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { git } from "../base.js";
import { blocked, refused, usageError } from "../errors.js";
import { gitOut } from "../git.js";
import { requireApproved } from "../job/approvals.js";
import { blockJob } from "../job/blocking.js";
import type { Job } from "../job/schema.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { findProject, type Project } from "../paths.js";
import { fixReportPath } from "../next.js";
import { ensureWorktree } from "../worktrees.js";
import { parseSliceArg } from "./gate.js";

/**
 * After an agent fixed the review findings of slice `n`: checks the tree is clean, there are new commits
 * on top of the recorded head and no commit names the job; records the new head and marks the slice
 * stale. A refusal is given one retry; the second one in a row blocks the job.
 */
export async function finishFix(project: Project, found: Job, n: number): Promise<Job> {
  const job = await resolveJob(project, found.id);
  await requireApproved(project, job, ["building"], `vost fix-done ${job.id} ${n}`);
  const slice = job.slices.find((s) => s.n === n);
  if (!slice) throw refused(`job ${job.id} has no slice ${n}`);
  if (!job.pendingFixes.includes(n)) throw refused(`slice ${n} has no review findings to fix`);
  if (slice.headCommit === null) throw refused(`slice ${n} has not been prepared`);
  const dir = await ensureWorktree(project, job, n);
  const sliceDir = join(jobDir(project, job.id), "slices", String(n));
  const marker = join(sliceDir, "fix-failures");

  const head = (await gitOut(dir, ["rev-parse", "HEAD"])) ?? "";
  const problem = async (): Promise<string | null> => {
    const dirty = await gitOut(dir, ["status", "--porcelain"]);
    if (dirty) return `the worktree has uncommitted changes:\n${dirty}`;
    if (head === slice.headCommit || (await git(project, ["merge-base", "--is-ancestor", slice.headCommit!, head], dir)).code !== 0) {
      return "there are no new commits on top of the slice's last commit; fix the findings with new commits";
    }
    const messages = (await gitOut(dir, ["log", "--format=%B%x00", `${slice.headCommit}..${head}`])) ?? "";
    if (messages.includes(job.id)) return `a commit message contains the job ID ${job.id}; reword it (the job ID never appears in commits)`;
    const report = fixReportPath(project, job, slice);
    return existsSync(report) ? null : `there is no report file at ${report}; write it there (never in the worktree)`;
  };
  const why = await problem();
  if (why !== null) {
    await mkdir(sliceDir, { recursive: true });
    if (!existsSync(marker)) {
      await writeFile(marker, "1\n");
      throw refused(`the fix of slice ${n} is not finished: ${why} (the agent gets one more run)`);
    }
    await rm(marker, { force: true });
    await blockJob(project, job, `The fix of slice ${n} could not be finished after a retry: ${why}.`, "Look at the worktree, then answer with /vost:answer.");
    throw blocked(`the fix of slice ${n} is not finished: ${why}; the job is blocked`);
  }
  await rm(marker, { force: true });
  return updateJob(project, job.id, (j) => ({
    ...j,
    pendingFixes: j.pendingFixes.filter((k) => k !== n),
    slices: j.slices.map((s) => (s.n === n ? { ...s, headCommit: head, attempt: 0, state: "stale" as const } : s)),
  }));
}

export const fixDoneCommand: Command = {
  usage: "<id> <slice>   record the fix of a slice's review findings (the slice goes back to the gate)",
  async run(args, ctx) {
    if (args.length !== 2) throw usageError("usage: vost fix-done <id> <slice>");
    const n = parseSliceArg(args[1]!);
    const project = await findProject(ctx.cwd);
    const job = await finishFix(project, await resolveJob(project, args[0]!), n);
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, slice: n, pendingFixes: job.pendingFixes })}\n`);
    else ctx.err(`${job.id}: slice ${n} fixed; ${job.pendingFixes.length ? `slice(s) ${job.pendingFixes.join(", ")} still to fix` : "no fixes left"}\n`);
    return 0;
  },
};
