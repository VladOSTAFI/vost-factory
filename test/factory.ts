import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach } from "vitest";
import { SliceSchema, type Job } from "../src/job/schema.js";
import { createJob, resolveJob, updateJob } from "../src/job/store.js";
import { findProject, type Project } from "../src/paths.js";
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

/** A repo with .vost/config.json and a queued job with two slices (unless `slices` is 1). */
export async function makeProject(config: Record<string, unknown> = baseConfig(), slices = 2) {
  const repo = makeRepo();
  toClean.push(repo, join(dirname(repo), `.worktrees-${basename(repo)}`));
  appendFileSync(join(repo, ".git", "info", "exclude"), ".vost/\n");
  mkdirSync(join(repo, ".vost"));
  writeFileSync(join(repo, ".vost", "config.json"), JSON.stringify(config, null, 2));
  const project: Project = await findProject(repo);
  const created = await createJob(project, { title: "Export CSV", source: { type: "text", ref: "inline", sha256: "a".repeat(64) }, base: "main" });
  const job = await updateJob(project, created.id, (j) => ({
    ...j,
    state: "queued",
    slices: Array.from({ length: slices }, (_, i) =>
      SliceSchema.parse({ n: i + 1, title: `s${i + 1}`, branch: `feature/s${i + 1}`, worktree: `../.worktrees-${project.name}/feature/s${i + 1}` }),
    ),
  }));
  const reload = (): Promise<Job> => resolveJob(project, job.id);
  return { repo, project, job, reload };
}
