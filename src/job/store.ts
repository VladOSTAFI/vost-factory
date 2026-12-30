import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { blocked, refused, usageError } from "../errors.js";
import { withLock } from "../lock.js";
import type { Project } from "../paths.js";
import { JOB_ID, JobSchema, type Job, type Source, type State } from "./schema.js";

export const jobDir = (project: Project, id: string) => join(project.jobsDir, id);
const jobFile = (project: Project, id: string) => join(jobDir(project, id), "job.json");

/** Writes through a temp file in the same directory and renames it into place. */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "job";
}

type JobEvent = { at: string; job: string; from: State | null; to: State; resumeState?: State | null };

async function appendEvent(project: Project, ev: JobEvent): Promise<void> {
  await appendFile(join(jobDir(project, ev.job), "events.jsonl"), `${JSON.stringify(ev)}\n`);
}

function parseJob(text: string, file: string): Job {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw refused(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const r = JobSchema.safeParse(raw);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw refused(`invalid job file ${file}:\n${lines.join("\n")}`);
  }
  return r.data;
}

export async function readJob(project: Project, id: string): Promise<Job> {
  const file = jobFile(project, id);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw refused(`no job ${id} (${file} not found)`);
  }
  return parseJob(text, file);
}

export async function createJob(
  project: Project,
  input: { title: string; source: Source; base: string },
): Promise<Job> {
  await mkdir(project.jobsDir, { recursive: true });
  return withLock(join(project.jobsDir, ".create.lock"), async () => {
    const seqs = (await readdir(project.jobsDir)).flatMap((n) => {
      const m = /^(\d+)-/.exec(n);
      return m ? [Number(m[1])] : [];
    });
    const seq = Math.max(0, ...seqs) + 1;
    const id = `${String(seq).padStart(3, "0")}-${slugify(input.title)}`;
    const now = new Date().toISOString();
    const job = JobSchema.parse({
      schemaVersion: 1,
      id,
      title: input.title,
      source: input.source,
      base: input.base,
      state: "design",
      createdAt: now,
      updatedAt: now,
    });
    await mkdir(jobDir(project, id));
    await writeFileAtomic(jobFile(project, id), `${JSON.stringify(job, null, 2)}\n`);
    await appendEvent(project, { at: now, job: id, from: null, to: "design" });
    return job;
  });
}

/** Applies `change` under the job lock, validates and writes atomically, logs state changes. */
export async function updateJob(project: Project, id: string, change: (job: Job) => Job): Promise<Job> {
  if (!JOB_ID.test(id)) throw usageError(`invalid job id "${id}"`);
  return withLock(join(jobDir(project, id), "job.lock"), async () => {
    const before = await readJob(project, id);
    const changed = change(structuredClone(before));
    if (changed.id !== before.id) throw blocked(`a change must not alter the job id (${before.id} -> ${changed.id})`);
    const now = new Date().toISOString();
    const after = JobSchema.parse({ ...changed, updatedAt: now });
    await writeFileAtomic(jobFile(project, id), `${JSON.stringify(after, null, 2)}\n`);
    if (after.state !== before.state) {
      await appendEvent(project, { at: now, job: id, from: before.state, to: after.state, resumeState: after.resumeState });
    }
    return after;
  });
}

export type BrokenJob = { id: string; problem: string };

/** Every job of the project, plus the job folders whose job.json cannot be read (missing, not JSON, invalid). */
export async function listJobsDetailed(project: Project): Promise<{ jobs: Job[]; broken: BrokenJob[] }> {
  let names: string[];
  try {
    names = await readdir(project.jobsDir);
  } catch {
    return { jobs: [], broken: [] };
  }
  const ids = names.filter((n) => JOB_ID.test(n)).sort();
  const jobs: Job[] = [];
  const broken: BrokenJob[] = [];
  for (const id of ids) {
    try {
      jobs.push(await readJob(project, id));
    } catch (e) {
      broken.push({ id, problem: e instanceof Error ? e.message : String(e) });
    }
  }
  return { jobs, broken };
}

/** Every readable job. A job whose job.json is broken is skipped (and reported through `warn`): it never hides the others. */
export async function listJobs(project: Project, warn?: (message: string) => void): Promise<Job[]> {
  const { jobs, broken } = await listJobsDetailed(project);
  for (const b of broken) warn?.(`skipping job ${b.id}: ${b.problem.split("\n")[0]}`);
  return jobs;
}

const FINISHED: State[] = ["done", "cancelled"];
export const isFinished = (job: Job) => FINISHED.includes(job.state);

export const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * Finds a job by ID, ticket (case-insensitive) or the branch of one of its slices.
 * Several matches are only resolved when exactly one of them is unfinished.
 */
export async function resolveJob(project: Project, ref: string): Promise<Job> {
  if (!REF_PATTERN.test(ref)) throw usageError(`invalid job reference "${ref}"`);
  // an exact job ID is read directly, so a broken job.json reports its own problem
  if (JOB_ID.test(ref) && existsSync(jobFile(project, ref))) return readJob(project, ref);
  const jobs = await listJobs(project);
  const lower = ref.toLowerCase();
  const matches = jobs.filter(
    (j) => j.source.ticket?.toLowerCase() === lower || j.slices.some((s) => s.branch === ref),
  );
  if (matches.length === 0) throw refused(`no job matches "${ref}"`);
  if (matches.length === 1) return matches[0]!;
  const open = matches.filter((j) => !isFinished(j));
  if (open.length === 1) return open[0]!;
  const list = matches.map((j) => `  ${j.id}  ${j.state}  ${j.title}`).join("\n");
  throw refused(`"${ref}" matches several jobs; use the job ID:\n${list}`);
}
