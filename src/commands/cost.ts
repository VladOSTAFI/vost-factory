import type { Command } from "../cli.js";
import { jobRuns, orchestrationCost, type JobCost } from "../cost.js";
import { COST_NOTES, fmtTokens, fmtUsd, stageTable } from "../costText.js";
import { usageError } from "../errors.js";
import type { Job } from "../job/schema.js";
import { listJobs, resolveJob, updateJob } from "../job/store.js";
import { findProject } from "../paths.js";

/** Recomputes cost, tokens, models and time per stage from the transcripts. Never contacts GitHub. */
export const costCommand: Command = {
  usage: "[id]   cost, tokens and time per stage, from Claude Code's transcripts (use --json)",
  async run(args, ctx) {
    if (args.length > 1) throw usageError("usage: vost cost [--json] [<id>]");
    const project = await findProject(ctx.cwd);
    const jobs: Job[] = args[0] !== undefined ? [await resolveJob(project, args[0])] : await listJobs(project, (w) => ctx.err(`vost: warning: ${w}\n`));
    const costs = jobs.length > 0 ? await jobRuns(project, jobs) : new Map<string, JobCost>();
    const out: { id: string; title: string; total: number | null; stages: JobCost["stages"]; runs: JobCost["runs"] }[] = [];
    for (const j of jobs) {
      const jc = costs.get(j.id);
      if (!jc) continue;
      // runs are saved only when found, a cost only when known and changed
      const runsChanged = jc.runs.length > 0 && JSON.stringify(jc.runs) !== JSON.stringify(j.runs);
      const costChanged = jc.total !== null && jc.total !== j.costUsd;
      if (runsChanged || costChanged) await updateJob(project, j.id, (x) => ({ ...x, ...(costChanged ? { costUsd: jc.total } : {}), ...(runsChanged ? { runs: jc.runs } : {}) }));
      out.push({ id: j.id, title: j.title, total: jc.total, stages: jc.stages, runs: jc.runs });
    }
    const orchestration = await orchestrationCost(project);
    if (ctx.json) {
      ctx.out(`${JSON.stringify({ jobs: out.map(({ id, total, stages, runs }) => ({ id, total, stages, runs })), orchestration, notes: COST_NOTES }, null, 2)}\n`);
      return 0;
    }
    if (out.length === 0) ctx.out("No jobs yet.\n");
    for (const j of out) ctx.out(`${j.id}  ${j.title}\ntotal: ${fmtUsd(j.total)}\n${stageTable(j.stages, "  ")}\n`);
    const t = orchestration.tokens;
    ctx.out(`orchestration (your session, since the runner started): ${orchestration.runs === 0 ? "n/a" : `${fmtUsd(orchestration.costUsd)}, ${fmtTokens(t.input + t.output + t.cacheRead + t.cacheWrite)} tokens`}\n`);
    return 0;
  },
};
