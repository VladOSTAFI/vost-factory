import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "../cli.js";
import { loadConfig } from "../config.js";
import { jobCosts, overBudget } from "../cost.js";
import { blockJob } from "../job/blocking.js";
import type { Job } from "../job/schema.js";
import { usageError } from "../errors.js";
import { listJobs, updateJob } from "../job/store.js";
import { nextActions, type NextEnv } from "../next.js";
import { readRestackMarker } from "../restack.js";
import { currentAnswer } from "../job/answers.js";
import { missingBriefs } from "../briefs.js";
import { reviewsDone } from "../reviews.js";
import { findProject, type Project } from "../paths.js";
import { refreshJobs } from "../refresh.js";

/** The plugin folder: the bundle is dist/vost.mjs, one level below it. */
function pluginRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return here.endsWith(join("src", "commands")) ? join(here, "..", "..") : join(here, "..");
}

const BLOCKABLE = ["queued", "building", "reviewing", "publishing"];
const COSTED = ["queued", "building", "reviewing", "publishing", "pr_review", "blocked"];

/**
 * Reads the cost of the active jobs from the transcripts, records it in job.json, and blocks a job
 * whose known cost passed the limit. A cost that cannot be read changes nothing.
 */
async function refreshCosts(project: Project, jobs: Job[], max: number | null) {
  const byJob: Record<string, number | null> = {};
  let blockedAny = false;
  const active = jobs.filter((j) => COSTED.includes(j.state));
  const costs = active.length > 0 ? await jobCosts(project, active).catch(() => new Map<string, number | null>()) : new Map<string, number | null>();
  for (const j of active) {
    try {
      blockedAny = (await costOne(project, j, costs.get(j.id) ?? null, max, byJob)) || blockedAny;
    } catch {
      byJob[j.id] = null;
    }
  }
  return { byJob, blockedAny };
}

async function costOne(project: Project, j: Job, cost: number | null, max: number | null, byJob: Record<string, number | null>): Promise<boolean> {
  let blockedAny = false;
  {
    byJob[j.id] = cost;
    if (cost !== null && cost !== j.costUsd) await updateJob(project, j.id, (x) => ({ ...x, costUsd: cost }));
    if (BLOCKABLE.includes(j.state) && overBudget(max, j, cost)) {
      const limit = max! + j.costExtraUsd;
      const reason = `The job has cost $${cost!.toFixed(2)}, which passed its limit of $${limit.toFixed(2)} (maxCostUsdPerJob).`;
      const question = `Continue? Answering grants another $${max!.toFixed(2)}. To stop instead, cancel the job (/vost:cancel).`;
      const after = await blockJob(project, j, reason, question, { costBlocked: true });
      if (after.state === "blocked") blockedAny = true;
    }
  }
  return blockedAny;
}

export const nextCommand: Command = {
  usage: "[--running <key,key>]   what the orchestrator should do now (use --json)",
  async run(args, ctx) {
    let running: string[] = [];
    const i = args.indexOf("--running");
    if (i >= 0) {
      const v = args[i + 1];
      if (v === undefined) throw usageError("--running needs a comma-separated list of keys");
      running = v.split(",").filter(Boolean);
    }
    if (args.length !== (i >= 0 ? 2 : 0)) throw usageError("usage: vost next [--running <key,key>]");
    const project = await findProject(ctx.cwd);
    const { config, sha256, gateSha256 } = await loadConfig(project);
    const warn = (w: string) => ctx.err(`vost: warning: ${w}\n`);
    // a job with an action in flight is never rebased under its agent
    const busy = (id: string) => running.some((k) => k.split(":")[1] === id);
    let jobs = await refreshJobs(project, await listJobs(project, warn), warn, {}, (j) => !busy(j.id));
    const costs = await refreshCosts(project, jobs, config.maxCostUsdPerJob);
    if (costs.blockedAny) jobs = await listJobs(project);
    const env: NextEnv = { project, pluginRoot: pluginRoot(), reviewsDone: {}, briefsMissing: {}, conflicts: {}, answers: {}, costs: costs.byJob, configHashes: { gate: gateSha256, legacy: sha256 } };
    for (const j of jobs) {
      // a job whose files cannot be read is skipped with a warning; the other jobs go on
      try {
        if (j.state === "reviewing") env.reviewsDone![j.id] = await reviewsDone(project, j);
        if (j.state === "building") {
          const answer = await currentAnswer(project, j);
          if (answer) env.answers![j.id] = answer;
          const building = j.slices.find((s) => s.state === "building" && s.parentCommit !== null);
          if (building) env.briefsMissing![j.id] = await missingBriefs(project, j, building.n);
          const marker = await readRestackMarker(project, j.id);
          if (marker) env.conflicts![j.id] = marker;
        }
      } catch (e) {
        warn(`job ${j.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const actions = nextActions(jobs, config, running, env);
    if (ctx.json) ctx.out(`${JSON.stringify(actions)}\n`);
    else if (actions.length === 0) ctx.err("nothing to do\n");
    else {
      for (const a of actions) {
        const what = a.kind === "cli" ? `vost ${a.args.join(" ")}` : a.kind === "agent" ? `agent ${a.agent}` : `waiting: ${a.reason}`;
        ctx.err(`${a.key.padEnd(40)} ${what}\n`);
      }
    }
    return 0;
  },
};
