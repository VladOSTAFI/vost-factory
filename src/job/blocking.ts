import { existsSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "../paths.js";
import type { Job } from "./schema.js";
import { jobDir, readJob, updateJob } from "./store.js";
import { transition } from "./transitions.js";

const BLOCKABLE = ["queued", "building", "reviewing", "publishing"];

/**
 * Moves the job to `blocked` (when its state allows it) and writes the reason and the question for the user to
 * blocked.md. An earlier blocked.md (with the user's answers) is kept: the new block is appended, so the file
 * always ends with the current question, then with its answer. Returns the job as it is afterwards.
 */
export async function blockJob(project: Project, job: Job, reason: string, question: string, patch: Partial<Job> = {}): Promise<Job> {
  const dir = jobDir(project, job.id);
  await mkdir(dir, { recursive: true });
  const current = await readJob(project, job.id).catch(() => job);
  if (!BLOCKABLE.includes(current.state)) return current;
  const file = join(dir, "blocked.md");
  const section = `${reason.trim()}\n\n## Question\n\n${question.trim()}\n`;
  if (existsSync(file)) await appendFile(file, `\n---\n\n# Blocked ${new Date().toISOString()}\n\n${section}`);
  else await writeFile(file, `# Blocked\n\n${section}`);
  return updateJob(project, job.id, (j) => (BLOCKABLE.includes(j.state) ? { ...transition(j, "blocked", {}), ...patch } : j));
}
