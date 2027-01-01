import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./exec.js";
import type { Job } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";
import { openSlices, reviewRound, reviewsDir, type ReviewerName } from "./reviews.js";
import { worktreePath } from "./worktrees.js";

export type Dirt = { slice: number; worktree: string; entries: string[] };

/** `git status --porcelain` lines (every untracked file listed on its own); null when git fails. */
async function status(dir: string): Promise<string[] | null> {
  const r = await run("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, timeoutMs: 30_000 });
  if (r.code !== 0) return null;
  return r.stdout.split("\n").filter((l) => l.length > 0);
}

/** The open slices whose worktree (when it exists) has uncommitted or untracked entries, with those entries. */
export async function dirtyEntries(project: Project, job: Job): Promise<Dirt[]> {
  const out: Dirt[] = [];
  for (const s of openSlices(job)) {
    const dir = worktreePath(project, s);
    if (!existsSync(dir)) continue;
    const entries = await status(dir);
    if (entries && entries.length > 0) out.push({ slice: s.n, worktree: dir, entries });
  }
  return out;
}

/**
 * An untracked `<name>.md` or `<name>.json` at the root of an open worktree, named exactly like one of `names`, is a
 * report the agent wrote in the wrong place. It moves to where the reviewer's prompt named it, when that path is
 * still empty; the move is recorded in ledger.md. Returns the target paths moved.
 */
export async function moveMisplacedReports(project: Project, job: Job, names: ReviewerName[]): Promise<string[]> {
  const target = reviewsDir(project, job, reviewRound(job));
  const moved: string[] = [];
  for (const s of openSlices(job)) {
    const dir = worktreePath(project, s);
    if (!existsSync(dir)) continue;
    const entries = await status(dir);
    if (!entries) continue;
    for (const name of names) {
      for (const ext of ["md", "json"]) {
        const file = `${name}.${ext}`;
        const to = join(target, file);
        if (!entries.includes(`?? ${file}`) || existsSync(to)) continue;
        const from = join(dir, file);
        await mkdir(target, { recursive: true });
        await copyFile(from, to);
        await rm(from, { force: true });
        await appendFile(join(jobDir(project, job.id), "ledger.md"), `\nMoved misplaced report ${from} to ${to}\n`);
        moved.push(to);
      }
    }
  }
  return moved;
}

/** The dirt as a Markdown list, grouped by worktree. */
export const describeDirt = (dirt: Dirt[]): string => dirt.map((d) => `Slice ${d.slice} (${d.worktree}):\n${d.entries.map((e) => `- ${e}`).join("\n")}`).join("\n\n");
