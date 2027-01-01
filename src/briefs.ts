import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { refused } from "./errors.js";
import type { Job } from "./job/schema.js";
import { jobDir, writeFileAtomic } from "./job/store.js";
import type { Project } from "./paths.js";
import { parsePlan, planErrorText, planHeader, taskText, type ParsedPlan } from "./plan/parse.js";
import { jobSettings } from "./settings.js";
import { worktreePath } from "./worktrees.js";

const sliceFolder = (project: Project, job: Job, slice: number) => join(jobDir(project, job.id), "slices", String(slice));

export const briefPath = (project: Project, job: Job, slice: number, task: number) => join(sliceFolder(project, job, slice), `task-${task}-brief.md`);

async function readPlan(project: Project, job: Job): Promise<{ markdown: string; plan: ParsedPlan }> {
  const markdown = await readFile(join(jobDir(project, job.id), "plan.md"), "utf8");
  const plan = parsePlan(markdown);
  if (Array.isArray(plan)) throw refused(`plan.md of job ${job.id} is invalid:\n${planErrorText(plan)}`);
  return { markdown, plan };
}

/** Writes the brief of every task of slice `n` (overwriting) and returns the paths. */
export async function writeBriefs(project: Project, job: Job, n: number, config: Config): Promise<string[]> {
  const slice = job.slices.find((s) => s.n === n);
  if (!slice) throw refused(`job ${job.id} has no slice ${n}`);
  const { markdown, plan } = await readPlan(project, job);
  const spec = plan.slices.find((s) => s.n === n);
  if (!spec) return [];
  const settings = jobSettings(job, config);
  const header = planHeader(markdown);
  const paths: string[] = [];
  for (const k of spec.tasks) {
    const ref = plan.tasks.find((t) => t.n === k)!;
    const sliceDir = sliceFolder(project, job, n);
    const lines = [
      `Job folder: ${jobDir(project, job.id)}`,
      `Worktree: ${worktreePath(project, slice)}`,
      `Branch: ${slice.branch}`,
      `Slice: ${n} of ${job.slices.length}: ${slice.title}`,
      `Task: ${k} of slice ${n}`,
      `Task review: ${settings.taskReview}`,
      `Implementer model: ${settings.models.implementer}`,
      `Task reviewer model: ${settings.models.taskReviewer}`,
      `Report: ${join(sliceDir, `task-${k}-report.md`)}`,
    ];
    if (settings.taskReview === "always") lines.push(`Review: ${join(sliceDir, `task-${k}-review.md`)}`);
    for (const d of ref.dependsOn) {
      const dep = plan.tasks.find((t) => t.n === d);
      if (dep) lines.push(`Depends on: Task ${d}: ${dep.title}`);
    }
    lines.push(
      "",
      "## Plan context",
      "",
      header,
      "",
      "## Your task",
      "",
      taskText(markdown, k) ?? `### Task ${k}: ${ref.title}`,
      "",
      "## Rules",
      "",
      "- Write the test first, watch it fail, then implement (test-driven development).",
      "- Commit only in this worktree, in small commits.",
      "- Never put the job ID in a commit message.",
      "- Never push and never run gh.",
      "- Finally, write the report only to the path above, never in the worktree.",
      "",
    );
    const file = briefPath(project, job, n, k);
    await mkdir(dirname(file), { recursive: true });
    await writeFileAtomic(file, lines.join("\n"));
    paths.push(file);
  }
  return paths;
}

/** The task numbers of slice `n` in plan order; empty when plan.md cannot be read or has no such slice. */
export async function sliceTasks(project: Project, job: Job, n: number): Promise<number[]> {
  let plan: ParsedPlan;
  try {
    plan = (await readPlan(project, job)).plan;
  } catch {
    return [];
  }
  return plan.slices.find((s) => s.n === n)?.tasks ?? [];
}

/** True when a brief of slice `n` is missing on disk (a slice prepared before 1.3.0, or a deleted file). */
export async function missingBriefs(project: Project, job: Job, n: number): Promise<boolean> {
  // no tasks: nothing prepare could write
  return (await sliceTasks(project, job, n)).some((k) => !existsSync(briefPath(project, job, n, k)));
}
