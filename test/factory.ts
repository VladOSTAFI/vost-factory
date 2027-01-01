import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach } from "vitest";
import { SliceSchema, type Job } from "../src/job/schema.js";
import { createJob, resolveJob, updateJob } from "../src/job/store.js";
import { fixReportPath } from "../src/next.js";
import { findProject, type Project } from "../src/paths.js";
import { VALID_PLAN } from "./fixtures.js";
import { makeRepo } from "./helpers.js";

const toClean: string[] = [];

/** Removes the sibling worktree folders and repos created by makeProject after each test. */
export function cleanupAfterEach(): void {
  afterEach(() => {
    for (const d of toClean.splice(0)) rmSync(d, { recursive: true, force: true });
  });
}

export const baseConfig = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  setup: [],
  checks: [{ name: "ok", run: "true", timeoutSec: 30 }],
  protectedPaths: [".github/workflows/**"],
  ...over,
});

/** Records approvals matching the design.md and plan.md on disk now (what /vost:approve would record). */
export async function approveDocs(project: Project, id: string): Promise<Job> {
  const sha = (f: string) => createHash("sha256").update(readFileSync(join(project.jobsDir, id, f))).digest("hex");
  return updateJob(project, id, (j) => ({ ...j, approvals: { design: { sha256: sha("design.md"), at: "t" }, plan: { sha256: sha("plan.md"), at: "t" } } }));
}

/**
 * A repo with .vost/config.json and a building job with two slices (unless `slices` is 1), whose design.md and
 * plan.md are approved.
 */
export async function makeProject(config: Record<string, unknown> = baseConfig(), slices = 2) {
  const repo = makeRepo();
  toClean.push(repo, join(dirname(repo), `.worktrees-${basename(repo)}`));
  appendFileSync(join(repo, ".git", "info", "exclude"), ".vost/\n");
  mkdirSync(join(repo, ".vost"));
  writeFileSync(join(repo, ".vost", "config.json"), JSON.stringify(config, null, 2));
  const project: Project = await findProject(repo);
  const created = await createJob(project, { title: "Export CSV", source: { type: "text", ref: "inline", sha256: "a".repeat(64) }, base: "main" });
  writeFileSync(join(project.jobsDir, created.id, "design.md"), "# design\n");
  writeFileSync(join(project.jobsDir, created.id, "plan.md"), VALID_PLAN);
  await approveDocs(project, created.id);
  const job = await updateJob(project, created.id, (j) => ({
    ...j,
    state: "building",
    slices: Array.from({ length: slices }, (_, i) =>
      SliceSchema.parse({ n: i + 1, title: `s${i + 1}`, branch: `feature/s${i + 1}`, worktree: `../.worktrees-${project.name}/feature/s${i + 1}` }),
    ),
  }));
  const reload = (): Promise<Job> => resolveJob(project, job.id);
  return { repo, project, job, reload };
}

/** What a fix agent leaves: its report file (fix-done requires it). */
export function writeFixReport(project: Project, job: Job, n: number): void {
  const slice = job.slices.find((s) => s.n === n)!;
  const file = fixReportPath(project, job, slice);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "# fix report\n");
}
