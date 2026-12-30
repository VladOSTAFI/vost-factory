import { existsSync } from "node:fs";
import { run } from "./exec.js";
import type { Job } from "./job/schema.js";
import { updateJob } from "./job/store.js";
import { transition } from "./job/transitions.js";
import type { Project } from "./paths.js";
import { ghBinary, type StackOpts } from "./stack.js";
import { removeWorktrees, worktreePath } from "./worktrees.js";

export type RefreshResult = {
  job: Job;
  /** Messages for the user (GitHub unreachable, a PR closed without merging). */
  warnings: string[];
  /** Slices whose PR was closed without merging. */
  closed: number[];
  /** Slices found merged by this refresh. */
  merged: number[];
  /** Worktrees removed because the job is done. */
  removed: string[];
  /** Worktrees kept because they have uncommitted changes. */
  kept: string[];
};

const ACTIVE = ["building", "reviewing", "publishing", "pr_review", "blocked"];

type PrState = { number: number; state: string };

/** `gh pr view <branch>`; null when the PR is gone, throws a message when GitHub cannot be reached. */
async function prState(project: Project, branch: string, opts: StackOpts): Promise<PrState | null> {
  const r = await run(ghBinary(opts), ["pr", "view", branch, "--json", "number,state"], { cwd: project.root, timeoutMs: 60_000 });
  if (r.code !== 0) {
    if (/no pull requests? found/i.test(r.stderr + r.stdout)) return null;
    throw new Error((r.stderr || r.stdout || r.spawnError || `gh exited with ${r.code}`).trim());
  }
  try {
    return JSON.parse(r.stdout) as PrState;
  } catch {
    throw new Error("gh pr view did not print valid JSON");
  }
}

/**
 * Reads the state of the PRs of a job from GitHub. A merged PR marks its slice `merged`; when every slice is
 * merged a job in pr_review becomes `done` and its clean worktrees are removed (a dirty one is kept and listed).
 * A PR closed without merging is reported and changes nothing. When GitHub cannot be reached the last known
 * state is returned with a warning: this never throws because of the network.
 */
export async function refreshJob(project: Project, job: Job, opts: StackOpts = {}): Promise<RefreshResult> {
  const result: RefreshResult = { job, warnings: [], closed: [], merged: [], removed: [], kept: [] };
  const watched = job.slices.filter((s) => s.pr !== null && s.state !== "merged");
  if (!ACTIVE.includes(job.state) || watched.length === 0) return result;

  for (const s of watched) {
    let pr: PrState | null;
    try {
      pr = await prState(project, s.branch, opts);
    } catch (e) {
      result.warnings.push(`cannot reach GitHub (${(e as Error).message.split("\n")[0]}); showing the last known state of ${job.id}`);
      return result;
    }
    if (pr === null) result.warnings.push(`the PR of ${s.branch} (slice ${s.n}) was not found on GitHub`);
    else if (pr.state === "MERGED") result.merged.push(s.n);
    else if (pr.state === "CLOSED") {
      result.closed.push(s.n);
      result.warnings.push(`PR #${pr.number} of ${s.branch} (slice ${s.n}) was closed without merging`);
    }
  }

  let current = job;
  if (result.merged.length > 0) {
    current = await updateJob(project, job.id, (j) => ({ ...j, slices: j.slices.map((s) => (result.merged.includes(s.n) ? { ...s, state: "merged" as const } : s)) }));
  }
  if (current.state === "pr_review" && current.slices.length > 0 && current.slices.every((s) => s.state === "merged")) {
    current = await updateJob(project, job.id, (j) => transition(j, "done", { allPrsMerged: true }));
    const { removed, kept } = await removeWorktrees(project, current);
    result.removed = removed;
    result.kept = kept;
  }
  result.job = current;
  return result;
}

export async function refresh(project: Project, job: Job, opts: StackOpts = {}): Promise<Job> {
  return (await refreshJob(project, job, opts)).job;
}

/** Worktrees of a finished job that still exist (they had uncommitted changes, so completion kept them). */
export function leftoverWorktrees(project: Project, job: Job): string[] {
  if (job.state !== "done") return [];
  return job.slices.map((s) => worktreePath(project, s)).filter((d) => existsSync(d));
}

/** Refreshes every job; GitHub problems become warnings through `warn`, never failures. */
export async function refreshJobs(project: Project, jobs: Job[], warn: (message: string) => void, opts: StackOpts = {}): Promise<Job[]> {
  const out: Job[] = [];
  let unreachable = false;
  for (const job of jobs) {
    if (unreachable) {
      out.push(job);
      continue;
    }
    const r = await refreshJob(project, job, opts);
    // one message is enough when GitHub cannot be reached
    for (const w of r.warnings) {
      if (w.startsWith("cannot reach GitHub")) unreachable = true;
      warn(w);
    }
    for (const d of r.kept) warn(`kept ${d}: it has uncommitted changes`);
    out.push(r.job);
  }
  return out;
}
