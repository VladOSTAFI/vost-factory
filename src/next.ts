import { join } from "node:path";
import type { Config } from "./config.js";
import type { Job, Slice } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";
import { worktreePath } from "./worktrees.js";

export type Action = { key: string; jobId: string } & (
  | { kind: "cli"; args: string[] }
  | {
      kind: "agent";
      agent: string;
      model?: string;
      prompt: string;
      /** CLI arguments to run when the agent has finished, before asking for the next actions. */
      after?: string[];
    }
  | { kind: "waiting"; reason: string }
);

/** Where the prompts point: the project, and the plugin folder that holds the skills. */
export type NextEnv = { project: Project; pluginRoot: string };

const HOLDS_SLOT = ["building", "reviewing", "publishing"];

/** The prompt of a slice-lead. It starts with the four fixed lines every agent prompt starts with. */
export function sliceLeadPrompt(env: NextEnv, job: Job, slice: Slice, config: Config): string {
  const dir = jobDir(env.project, job.id);
  const sliceDir = join(dir, "slices", String(slice.n));
  const retry = slice.attempt > 0 && slice.gate?.verdict === "fail";
  const lines = [
    `Job folder: ${dir}`,
    `Worktree: ${worktreePath(env.project, slice)}`,
    `Branch: ${slice.branch}`,
    `Slice: ${slice.n} of ${job.slices.length}: ${slice.title}`,
    "",
    `Plan: ${join(dir, "plan.md")} (the tasks of slice ${slice.n} are listed in its vost-slices block)`,
    `Design: ${join(dir, "design.md")}`,
    `Ledger: ${join(dir, "ledger.md")}`,
    `Slice folder: ${sliceDir} (task briefs, reports, review packages; set VOST_SDD_WORKSPACE to it)`,
    `Skill folder: ${join(env.pluginRoot, "skills", "subagent-driven-development")} (read SKILL.md there first and follow it)`,
    `Result file: ${join(sliceDir, "result.json")}`,
    `Maximum fix rounds per task review: ${config.maxRounds}`,
    "",
    "Drive every task of this slice, in order, through a fresh implementer and a task reviewer. If the ledger already shows finished tasks of this slice, resume after them and never repeat them.",
    `If ${join(dir, "blocked.md")} exists and ends with an Answer section, that answer is the user's decision: follow it.`,
    `If ${join(sliceDir, "result.json")} already exists with status ready and every task has its report, do nothing more and return its status line.`,
    `If ${join(sliceDir, "finish-feedback.md")} exists, read it first: the CLI refused to finish the slice for the reasons it lists. Fix them.`,
  ];
  if (retry) {
    lines.push(
      `The gate failed ${slice.attempt} time(s). The log of the last failure is ${join(sliceDir, `gate-${slice.attempt}.log`)}; read it and fix the failing checks with new commits.`,
    );
  }
  return lines.join("\n");
}

function sliceAction(env: NextEnv, job: Job, config: Config): Action {
  const base = { jobId: job.id };
  const slice = job.slices.find((s) => s.state !== "passed" && s.state !== "merged");
  if (!slice) return { ...base, key: `wait:${job.id}`, kind: "waiting", reason: "every slice passed the gate; the final review is not part of this release" };
  const n = String(slice.n);
  switch (slice.state) {
    case "pending":
      return { ...base, key: `prepare:${job.id}:${n}`, kind: "cli", args: ["prepare", job.id, n] };
    case "gating":
    case "stale":
      return { ...base, key: `gate:${job.id}:${n}`, kind: "cli", args: ["gate", job.id, n] };
    default: {
      // building; a slice that has used every round is not started again, slice-done blocks the job
      if (slice.attempt >= config.maxRounds + slice.extraRounds && slice.gate?.verdict === "fail") {
        return { ...base, key: `slice-done:${job.id}:${n}`, kind: "cli", args: ["slice-done", job.id, n] };
      }
      if (slice.parentCommit === null) return { ...base, key: `prepare:${job.id}:${n}`, kind: "cli", args: ["prepare", job.id, n] };
      return {
        ...base,
        key: `lead:${job.id}:${n}`,
        kind: "agent",
        agent: "vost:slice-lead",
        prompt: sliceLeadPrompt(env, job, slice, config),
        after: ["slice-done", job.id, n],
      };
    }
  }
}

/**
 * Pure. What the orchestrator should do now: at most one step per job, oldest job first, so
 * nothing is started twice (`running` holds the keys already in flight) and a job never has two
 * steps at once. Jobs waiting for you get no action.
 */
export function nextActions(jobs: Job[], config: Config, running: string[], env: NextEnv): Action[] {
  const sorted = [...jobs].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const inFlight = new Set(running);
  let slots = sorted.filter((j) => HOLDS_SLOT.includes(j.state) || (j.state === "queued" && inFlight.has(`start:${j.id}`))).length;
  const out: Action[] = [];
  for (const job of sorted) {
    if (job.state === "queued") {
      const key = `start:${job.id}`;
      if (inFlight.has(key)) continue;
      if (slots < config.concurrency) {
        slots++;
        out.push({ key, jobId: job.id, kind: "cli", args: ["start", job.id] });
      } else {
        out.push({ key: `wait:${job.id}`, jobId: job.id, kind: "waiting", reason: `no free queue slot (concurrency ${config.concurrency})` });
      }
    } else if (job.state === "building") {
      const action = sliceAction(env, job, config);
      if (!inFlight.has(action.key)) out.push(action);
    } else if (job.state === "reviewing" || job.state === "publishing") {
      out.push({ key: `wait:${job.id}`, jobId: job.id, kind: "waiting", reason: `${job.state} is not part of this release` });
    }
  }
  return out;
}
