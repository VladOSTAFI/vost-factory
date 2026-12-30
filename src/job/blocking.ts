import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "../paths.js";
import type { Job } from "./schema.js";
import { jobDir, updateJob } from "./store.js";
import { transition } from "./transitions.js";

const BLOCKABLE = ["queued", "building", "reviewing", "publishing"];

/**
 * Moves the job to `blocked` (when its state allows it) and writes the reason and the
 * question for the user to blocked.md. Returns the job as it is afterwards.
 */
export async function blockJob(project: Project, job: Job, reason: string, question: string, patch: Partial<Job> = {}): Promise<Job> {
  const dir = jobDir(project, job.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "blocked.md"), `# Blocked\n\n${reason.trim()}\n\n## Question\n\n${question.trim()}\n`);
  return updateJob(project, job.id, (j) => (BLOCKABLE.includes(j.state) ? { ...transition(j, "blocked", {}), ...patch } : j));
}
