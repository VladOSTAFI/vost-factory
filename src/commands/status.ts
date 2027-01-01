import { gateSeconds, stageRows } from "../cost.js";
import { COST_NOTES, stageTable } from "../costText.js";
import type { Command } from "../cli.js";
import { approvalsValid } from "../job/approvals.js";
import type { Job } from "../job/schema.js";
import { listJobsDetailed, resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { leftoverWorktrees, refreshJobs } from "../refresh.js";
import { refFrom } from "./common.js";

/** The state as the user reads it: a job finished without GitHub says so. */
export const stateText = (job: Job): string => (job.state === "done" && job.publishedLocally ? "Finished locally" : job.state);

/** The branches of a job finished locally, bottom first; empty for every other job. */
export const localBranches = (job: Job): string[] => (job.state === "done" && job.publishedLocally ? [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n).map((s) => s.branch) : []);

/** What the job needs from you, or an empty string. */
export function waitingFor(job: Job): string {
  switch (job.state) {
    case "design_review":
      return "approve the design (/vost:approve) or send it back (/vost:revise)";
    case "plan_review":
      return "approve the plan (/vost:approve) or send it back (/vost:revise)";
    case "blocked":
      if (job.approvalBlocked) return "a document changed after approval: approve it again (/vost:approve) or send it back (/vost:revise)";
      return "answer the question in blocked.md (/vost:answer)";
    case "pr_review":
      return "review the PRs, then merge or send feedback";
    default:
      return "";
  }
}

/** Prints to stdout: the /vost:status skill injects this output. */
export const statusCommand: Command = {
  usage: "[id]   show job states and what is waiting for you",
  async run(args, ctx) {
    const ref = await refFrom(args, ctx);
    const project = await findProject(ctx.cwd);
    if (ref !== "") {
      const [job] = await refreshJobs(project, [await resolveJob(project, ref)], (w) => ctx.err(`vost: warning: ${w}\n`));
      if (!job) return 0;
      const valid = await approvalsValid(job, project);
      const stages = stageRows(job, await gateSeconds(project, job));
      if (ctx.json) {
        ctx.out(`${JSON.stringify({ ...job, approvalsValid: valid, waitingFor: waitingFor(job) || null, branches: localBranches(job), stages, notes: COST_NOTES }, null, 2)}\n`);
        return 0;
      }
      ctx.out(`${job.id}  ${stateText(job)}${job.resumeState ? ` (was ${job.resumeState})` : ""}\n${job.title}\n`);
      ctx.out(`approvals: design ${valid.design ? "valid" : "no"}, plan ${valid.plan ? "valid" : "no"}\n`);
      for (const s of job.slices) {
        ctx.out(`slice ${s.n}  ${s.state.padEnd(8)} ${s.branch}${s.pr ? `  ${s.pr.url}` : ""}\n`);
      }
      const branches = localBranches(job);
      if (branches.length > 0) ctx.out(`branches (local, not pushed), bottom first:\n${branches.map((b) => `  ${b}\n`).join("")}`);
      ctx.out(`cost by stage:\n${stageTable(stages, "  ")}`);
      const w = waitingFor(job);
      if (w) ctx.out(`waiting for you: ${w}\n`);
      const left = leftoverWorktrees(project, job);
      if (left.length > 0) ctx.out(`worktrees kept (uncommitted changes, remove them yourself when done):\n${left.map((d) => `  ${d}\n`).join("")}`);
      return 0;
    }
    const { jobs: found, broken } = await listJobsDetailed(project);
    const jobs = await refreshJobs(project, found, (w) => ctx.err(`vost: warning: ${w}\n`));
    if (ctx.json) {
      const rows = [
        ...jobs.map((j) => ({ id: j.id, title: j.title, state: j.state, ...(j.publishedLocally && j.state === "done" ? { label: stateText(j) } : {}), waitingFor: waitingFor(j) || null })),
        ...broken.map((b) => ({ id: b.id, title: null, state: "unreadable", waitingFor: "fix or remove its job.json", problem: b.problem })),
      ];
      ctx.out(`${JSON.stringify(rows, null, 2)}\n`);
      return 0;
    }
    for (const b of broken) ctx.out(`${b.id.padEnd(28)} ${"unreadable".padEnd(14)} ${b.problem.split("\n")[0]}\n`);
    if (jobs.length === 0 && broken.length === 0) {
      ctx.out("No jobs yet.\n");
      return 0;
    }
    for (const j of jobs) {
      const w = waitingFor(j);
      ctx.out(`${j.id.padEnd(28)} ${stateText(j).padEnd(14)} ${j.title}${w ? `\n${" ".repeat(44)}-> ${w}` : ""}\n`);
      const left = leftoverWorktrees(project, j);
      if (left.length > 0) ctx.out(`${" ".repeat(44)}worktrees kept (uncommitted changes): ${left.join(", ")}\n`);
    }
    return 0;
  },
};
