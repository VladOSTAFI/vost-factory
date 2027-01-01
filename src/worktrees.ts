import { existsSync } from "node:fs";
import { mkdir, readdir, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { blocked, refused } from "./errors.js";
import { gitOut } from "./git.js";
import { baseCommit, runSetup } from "./base.js";
import { baseline } from "./baseline.js";
import { requireApproved } from "./job/approvals.js";
import { blockJob } from "./job/blocking.js";
import type { Job, Slice } from "./job/schema.js";
import { jobDir, updateJob } from "./job/store.js";
import type { Project } from "./paths.js";
import { failText, git } from "./base.js";
import { writeBriefs } from "./briefs.js";

/** Absolute worktree path of a slice; job.json stores it relative to the project root. */
export const worktreePath = (project: Project, slice: Slice) => resolve(project.root, slice.worktree);

function sliceOf(job: Job, n: number): Slice {
  const slice = job.slices.find((s) => s.n === n);
  if (!slice) throw refused(`job ${job.id} has no slice ${n}`);
  return slice;
}


async function branchExists(project: Project, branch: string): Promise<boolean> {
  return (await git(project, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

/**
 * Creates the slice's branch and worktree from the right parent, runs `setup`, and records
 * `worktree`, `parentCommit` and `headCommit`. A second call reuses the worktree. Runs only while the
 * job is building with both approvals valid. A branch (and worktree) left behind by an interrupted
 * call is adopted when it still points at the expected parent, so it holds nothing of anyone else.
 */
export async function prepareSlice(project: Project, job: Job, n: number): Promise<Slice> {
  await requireApproved(project, job, ["building"], `vost prepare ${job.id} ${n}`);
  const slice = sliceOf(job, n);
  const { config } = await loadConfig(project);
  const dir = worktreePath(project, slice);

  if (slice.parentCommit !== null) {
    // Already prepared: reuse the worktree, restoring it when the folder disappeared.
    await ensureWorktree(project, job, n);
    await writeBriefs(project, job, n, config);
    return sliceOf(job, n);
  }

  let parent: string;
  if (n === 1) {
    parent = await baseCommit(project, config.remote, job.base);
  } else {
    const prev = sliceOf(job, n - 1);
    if (prev.state !== "passed" || prev.gate?.verdict !== "pass" || prev.headCommit === null) {
      throw refused(`slice ${n} cannot start: slice ${n - 1} has not passed the gate`);
    }
    parent = prev.headCommit;
  }
  if (n === 1) {
    const result = await baseline(project, job);
    if (result.verdict !== "pass") throw blocked(`the baseline checks on ${job.base} did not pass; job ${job.id} is blocked`);
  }

  await mkdir(dirname(dir), { recursive: true });
  if (await branchExists(project, slice.branch)) {
    // adopt only our own leftover: the branch has no commit of its own and any worktree there is on that branch
    const tip = await gitOut(project.root, ["rev-parse", `refs/heads/${slice.branch}`]);
    if (tip !== parent) throw refused(`branch ${slice.branch} already exists; the factory never reuses a branch it did not create`);
    if (existsSync(join(dir, ".git"))) {
      if ((await gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"])) !== slice.branch) throw refused(`${dir} already exists and is not a worktree of this job`);
    } else {
      await git(project, ["worktree", "prune"]);
      if (existsSync(dir) && (await readdir(dir)).length > 0) throw refused(`${dir} already exists and is not a worktree of this job`);
      const add = await git(project, ["worktree", "add", dir, slice.branch]);
      if (add.code !== 0) throw blocked(`cannot create the worktree for ${slice.branch}: ${failText(add)}`);
    }
  } else {
    if (existsSync(dir)) throw refused(`${dir} already exists and is not a worktree of this job`);
    const add = await git(project, ["worktree", "add", "-b", slice.branch, dir, parent]);
    if (add.code !== 0) throw blocked(`cannot create the worktree for ${slice.branch}: ${failText(add)}`);
  }

  const logPath = join(jobDir(project, job.id), "slices", String(n), "setup.log");
  const failed = await runSetup(config.setup, dir, logPath);
  if (failed) {
    await git(project, ["worktree", "remove", "--force", dir]);
    await git(project, ["branch", "-D", slice.branch]);
    await blockJob(
      project,
      job,
      `The setup command failed in the worktree of slice ${n}: ${failed}. The log is ${logPath}.`,
      "Fix the setup command in .vost/config.json or the environment, then answer with /vost:answer to retry.",
    );
    throw blocked(`setup failed for slice ${n}: ${failed}; log kept at ${logPath}`);
  }

  const updated = await updateJob(project, job.id, (j) => ({
    ...j,
    slices: j.slices.map((s) =>
      s.n === n ? { ...s, parentCommit: parent, headCommit: parent, state: "building" as const } : s,
    ),
  }));
  await writeBriefs(project, updated, n, config);
  return sliceOf(updated, n);
}

/** Returns the slice's worktree path, recreating a missing folder from its branch. */
export async function ensureWorktree(project: Project, job: Job, n: number): Promise<string> {
  const slice = sliceOf(job, n);
  const dir = worktreePath(project, slice);
  if (existsSync(join(dir, ".git"))) return dir;
  await git(project, ["worktree", "prune"]);
  await mkdir(dirname(dir), { recursive: true });
  if (existsSync(dir) && (await readdir(dir)).length > 0) throw refused(`${dir} exists but is not a worktree`);
  const hasBranch = await branchExists(project, slice.branch);
  if (!hasBranch && slice.headCommit === null) throw refused(`slice ${n} was never prepared: no branch ${slice.branch} and no recorded commit`);
  const args = hasBranch
    ? ["worktree", "add", dir, slice.branch]
    : ["worktree", "add", "-b", slice.branch, dir, slice.headCommit!];
  const r = await git(project, args);
  if (r.code !== 0) throw blocked(`cannot restore the worktree of ${slice.branch}: ${failText(r)}`);
  return dir;
}

/** Removes the clean worktrees of a job; one with uncommitted changes is kept. */
export async function removeWorktrees(project: Project, job: Job): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const slice of job.slices) {
    const dir = worktreePath(project, slice);
    if (!existsSync(dir)) continue;
    const status = await gitOut(dir, ["status", "--porcelain"]);
    if (status !== "") {
      kept.push(dir);
      continue;
    }
    const r = await git(project, ["worktree", "remove", dir]);
    if (r.code === 0) removed.push(dir);
    else kept.push(dir);
  }
  // Drop the sibling folder (and empty branch folders) when nothing is left in it.
  const root = resolve(project.root, "..", `.worktrees-${project.name}`);
  await pruneEmpty(root);
  return { removed, kept };
}

async function pruneEmpty(dir: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return false;
  }
  let empty = true;
  for (const name of names) {
    if (!(await pruneEmpty(join(dir, name)))) empty = false;
  }
  if (!empty) return false;
  await rmdir(dir).catch(() => {});
  return true;
}
