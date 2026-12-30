import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { blocked, refused } from "./errors.js";
import { run } from "./exec.js";
import { gitOut } from "./git.js";
import { blockJob } from "./job/blocking.js";
import type { Job } from "./job/schema.js";
import { jobDir, resolveJob, updateJob } from "./job/store.js";
import type { Project } from "./paths.js";
import { ghStack, type StackOpts } from "./stack.js";
import { ensureWorktree, worktreePath } from "./worktrees.js";

export type RestackResult = { status: "done" } | { status: "conflict"; worktree: string; files: string[] };

/**
 * The progress of a restack done with plain git (before the job is published): the tip of every upper slice before
 * it moved, the commit each one was built on, the slices still to rebase, bottom first, and the one that stopped.
 */
export type GitRestack = { tips: Record<string, string>; oldBases: Record<string, string>; remaining: number[]; current: number | null };

/** Written while a conflict waits for an agent: which slice was restacked and where the rebase stopped. */
export type RestackMarker = { slice: number; worktree: string; files: string[]; git?: GitRestack };

export const restackMarkerPath = (project: Project, jobId: string) => join(jobDir(project, jobId), "restack.json");

export async function readRestackMarker(project: Project, jobId: string): Promise<RestackMarker | null> {
  try {
    return JSON.parse(await readFile(restackMarkerPath(project, jobId), "utf8")) as RestackMarker;
  } catch {
    return null;
  }
}

/** The lowest slice whose head differs from the next slice's parent, or null when the stack is consistent. */
export function needsRestack(job: Job): number | null {
  const slices = [...job.slices].sort((a, b) => a.n - b.n);
  for (let i = 0; i + 1 < slices.length; i++) {
    const lower = slices[i]!;
    const upper = slices[i + 1]!;
    if (lower.state === "merged") continue; // its commits are in the base now; the slices above are rebased onto the base
    if (lower.headCommit !== null && upper.parentCommit !== null && lower.headCommit !== upper.parentCommit) return lower.n;
  }
  return null;
}

/** Worktrees (absolute) of slice `n` and everything above it, bottom first. */
async function chain(project: Project, job: Job, n: number): Promise<string[]> {
  const dirs: string[] = [];
  for (const s of [...job.slices].filter((x) => x.n >= n).sort((a, b) => a.n - b.n)) dirs.push(await ensureWorktree(project, job, s.n));
  return dirs;
}

async function conflictAt(project: Project, job: Job, n: number): Promise<{ worktree: string; files: string[] } | null> {
  for (const s of [...job.slices].filter((x) => x.n >= n).sort((a, b) => a.n - b.n)) {
    const dir = worktreePath(project, s);
    if (!existsSync(dir)) continue;
    const files = (await gitOut(dir, ["diff", "--name-only", "--diff-filter=U"])) ?? "";
    const gitPath = await gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge"]);
    if (files !== "" || (gitPath !== null && existsSync(gitPath))) return { worktree: dir, files: files === "" ? [] : files.split("\n") };
  }
  return null;
}

/** Re-reads every head from the worktrees: slice `n` and above become stale, each parent is the head below it. */
async function refresh(project: Project, job: Job, n: number): Promise<void> {
  const heads = new Map<number, string>();
  for (const s of job.slices.filter((x) => x.n >= n)) heads.set(s.n, (await gitOut(worktreePath(project, s), ["rev-parse", "HEAD"])) ?? "");
  await updateJob(project, job.id, (j) => ({
    ...j,
    slices: j.slices.map((s) => {
      if (s.n < n) return s;
      const below = s.n > n ? heads.get(s.n - 1) : undefined;
      return { ...s, headCommit: heads.get(s.n) ?? s.headCommit, parentCommit: below ?? s.parentCommit, attempt: 0, state: "stale" as const };
    }),
  }));
}

async function conflict(project: Project, job: Job, n: number, state?: GitRestack): Promise<RestackResult> {
  const found = (await conflictAt(project, job, n)) ?? { worktree: worktreePath(project, job.slices.find((s) => s.n === n)!), files: [] };
  await writeFile(restackMarkerPath(project, job.id), `${JSON.stringify({ slice: n, ...found, ...(state ? { git: state } : {}) }, null, 2)}\n`);
  return { status: "conflict", ...found };
}

/** A job is published once any slice has a PR; from then on the stack belongs to gh stack. */
const published = (job: Job) => job.slices.some((s) => s.pr !== null);

const uppers = (job: Job, n: number) => job.slices.filter((s) => s.n > n && s.state !== "merged").sort((a, b) => a.n - b.n);
const sliceDir = (project: Project, job: Job, n: number) => worktreePath(project, job.slices.find((s) => s.n === n)!);
const head = async (dir: string) => (await gitOut(dir, ["rev-parse", "HEAD"])) ?? "";
const rebaseRunning = async (dir: string) => {
  const p = await gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge"]);
  const q = await gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-apply"]);
  return (p !== null && existsSync(p)) || (q !== null && existsSync(q));
};

/** What a plain-git restack of the slices above `n` starts from: each upper slice's tip and the commit it was built on. */
async function gitPlan(project: Project, job: Job, n: number): Promise<GitRestack> {
  const tips: Record<string, string> = {};
  const oldBases: Record<string, string> = {};
  const ups = uppers(job, n);
  for (const s of ups) tips[s.n] = await head(worktreePath(project, s));
  for (const [i, s] of ups.entries()) {
    if (i > 0) {
      oldBases[s.n] = tips[ups[i - 1]!.n]!;
      continue;
    }
    // the first slice above was built on slice n's old head: the recorded parent, or where the two branches fork
    const dir = worktreePath(project, s);
    const recorded = s.parentCommit;
    const under = recorded !== null && (await run("git", ["merge-base", "--is-ancestor", recorded, tips[s.n]!], { cwd: dir, timeoutMs: 30_000 })).code === 0;
    oldBases[s.n] = under ? recorded : ((await gitOut(dir, ["merge-base", tips[s.n]!, await head(sliceDir(project, job, n))])) ?? recorded ?? "");
  }
  return { tips, oldBases, remaining: ups.map((s) => s.n), current: null };
}

/** Rebases the remaining slices bottom first; returns the slice whose rebase stopped (and git's message), or null when all moved. */
async function gitLoop(project: Project, job: Job, state: GitRestack): Promise<{ k: number; why: string } | null> {
  while (state.remaining.length > 0) {
    const k = state.remaining[0]!;
    const below = job.slices.filter((s) => s.n < k && s.state !== "merged").sort((a, b) => b.n - a.n)[0]!;
    const newBase = await head(worktreePath(project, below));
    const oldBase = state.oldBases[k] ?? "";
    if (oldBase === "" || newBase === "") return { k, why: `no commit to rebase slice ${k} from or onto (old base "${oldBase}", new base "${newBase}")` };
    const r = await run("git", ["rebase", "--onto", newBase, oldBase], { cwd: sliceDir(project, job, k), timeoutMs: 120_000, env: { GIT_EDITOR: "true" } });
    if (r.code !== 0) {
      state.current = k;
      return { k, why: (r.stderr || r.stdout || r.spawnError || `git rebase exited with ${r.code}`).trim() };
    }
    state.remaining.shift();
    state.current = null;
  }
  return null;
}

/** Puts every upper slice back on the tip it had before the restack. */
async function gitAbortAll(project: Project, job: Job, state: GitRestack): Promise<void> {
  for (const [k, tip] of Object.entries(state.tips)) {
    const dir = sliceDir(project, job, Number(k));
    if (!existsSync(dir)) continue;
    if (await rebaseRunning(dir)) await run("git", ["rebase", "--abort"], { cwd: dir, timeoutMs: 120_000 });
    if ((await head(dir)) !== tip) await run("git", ["reset", "--hard", tip], { cwd: dir, timeoutMs: 120_000 });
  }
}

async function blockAgain(project: Project, job: Job, n: number, marker: RestackMarker): Promise<never> {
  await rm(restackMarkerPath(project, job.id), { force: true });
  await blockJob(
    project,
    job,
    `Restacking slice ${n} hit a conflict again after the agent's attempt to resolve it (${marker.files.join(", ") || "no file list"}). The rebase was aborted and every branch is back where it was.`,
    "Decide how the change in the lower slice and the slices above it should fit together, then answer with /vost:answer.",
  );
  throw blocked(`restack of slice ${n} conflicted again; the rebase was aborted and the job is blocked`);
}

/**
 * Moves slice `n`'s change into every slice above it. Before the job is published (no slice has a PR) this is plain
 * git: `git rebase --onto <new head below> <old head below>` in each upper worktree, bottom first. Once published it
 * is `gh stack rebase --upstack --no-trunk` from slice `n`'s worktree. Dirty worktrees refuse before anything
 * moves. A conflict is reported once with its worktree and files so an agent can resolve it and call again with
 * mode "continue"; a second conflict aborts the rebase and blocks the job. Mode "abort" restores every branch.
 */
export async function restack(project: Project, found: Job, n: number, mode?: "continue" | "abort", opts: StackOpts = {}): Promise<RestackResult> {
  const job = await resolveJob(project, found.id);
  const slice = job.slices.find((s) => s.n === n);
  if (!slice) throw refused(`job ${job.id} has no slice ${n}`);
  const dir = await ensureWorktree(project, job, n);
  const marker = await readRestackMarker(project, job.id);

  if (mode === "abort") {
    if (!marker) throw refused(`there is no restack of job ${job.id} in progress`);
    if (marker.git) await gitAbortAll(project, job, marker.git);
    else await ghStack(dir, ["rebase", "--abort"], opts);
    await rm(restackMarkerPath(project, job.id), { force: true });
    return { status: "done" };
  }

  if (mode === "continue") {
    if (!marker || marker.slice !== n) throw refused(`there is no conflicting restack of slice ${n} to continue`);
    if (marker.git) {
      const state = marker.git;
      const cwd = state.current === null ? marker.worktree : sliceDir(project, job, state.current);
      const r = await run("git", ["rebase", "--continue"], { cwd, timeoutMs: 120_000, env: { GIT_EDITOR: "true" } });
      if (r.code !== 0 || (await rebaseRunning(cwd))) {
        await gitAbortAll(project, job, state);
        return blockAgain(project, job, n, marker);
      }
      state.remaining.shift();
      state.current = null;
      if ((await gitLoop(project, job, state)) !== null) {
        await gitAbortAll(project, job, state);
        return blockAgain(project, job, n, marker);
      }
    } else {
      const r = await ghStack(dir, ["rebase", "--continue"], opts, [3]);
      if (r.code === 3) {
        await ghStack(dir, ["rebase", "--abort"], opts);
        return blockAgain(project, job, n, marker);
      }
    }
    await rm(restackMarkerPath(project, job.id), { force: true });
    await refresh(project, job, n);
    return { status: "done" };
  }

  if (marker) throw refused(`a restack of slice ${marker.slice} is waiting for its conflict to be resolved; continue or abort it`);
  const refusals = join(jobDir(project, job.id), `restack-refusals-${n}`);
  const dirty: string[] = [];
  for (const d of await chain(project, job, n)) {
    const status = await gitOut(d, ["status", "--porcelain"]);
    if (status) dirty.push(`${d}:\n${status}`);
  }
  if (dirty.length > 0) {
    const list = dirty.join("\n");
    if (!existsSync(refusals)) {
      await writeFile(refusals, "1\n");
      throw refused(`restack of slice ${n} refused, nothing moved; commit or discard the uncommitted changes first:\n${list}`);
    }
    await rm(refusals, { force: true });
    await blockJob(
      project,
      job,
      `Restacking slice ${n} was refused twice because these worktrees have uncommitted changes (a leftover or untracked file?):\n\n${list}`,
      "Commit or delete those changes, then answer with /vost:answer to restack again.",
    );
    throw blocked(`restack of slice ${n} refused twice: dirty worktree(s); the job is blocked`);
  }
  await rm(refusals, { force: true });
  if (!published(job)) {
    const state = await gitPlan(project, job, n);
    const stopped = await gitLoop(project, job, state);
    if (stopped !== null) {
      // only a real conflict goes to an agent; any other git failure puts everything back and blocks
      if ((await conflictAt(project, job, n)) !== null) return conflict(project, job, n, state);
      await gitAbortAll(project, job, state);
      await blockJob(
        project,
        job,
        `Restacking slice ${n} failed while rebasing slice ${stopped.k}, and not because of a conflict. Every branch is back where it was. git said:\n\n${stopped.why}`,
        "Fix the cause (look at the worktrees of the job), then answer with /vost:answer to restack again.",
      );
      throw blocked(`restack of slice ${n} failed at slice ${stopped.k}: ${stopped.why.split("\n")[0]}; the job is blocked`);
    }
  } else {
    const r = await ghStack(dir, ["rebase", "--upstack", "--no-trunk"], opts, [3]);
    if (r.code === 3) return conflict(project, job, n);
  }
  await refresh(project, job, n);
  return { status: "done" };
}
