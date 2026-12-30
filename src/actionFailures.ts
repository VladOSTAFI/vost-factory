import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { blockJob } from "./job/blocking.js";
import { jobDir, resolveJob } from "./job/store.js";
import { findProject, type Project } from "./paths.js";

/**
 * The CLI verbs `vost next` hands to the runner. A refusal (exit 3) or an environment error (exit 4) of one of
 * them leaves the job where it was, so `next` would hand out the same action again and again. The first such
 * failure is recorded in the job folder; the same action failing again right after blocks the job with the
 * CLI's message, so the user decides (/vost:answer clears the record). Any success of a runner verb for the job
 * (exit 0 or 1) clears it.
 */
export const RUNNER_VERBS: ReadonlySet<string> = new Set(["start", "prepare", "gate", "slice-done", "restack", "fix-done", "feedback-done", "review-start", "review-done", "publish"]);

const BLOCKABLE = ["queued", "building", "reviewing", "publishing"];

type Failure = { key: string; code: number; message: string; at: string };

export const actionFailureFile = (project: Project, jobId: string) => join(jobDir(project, jobId), "action-failure.json");

export async function clearActionFailure(project: Project, jobId: string): Promise<void> {
  await rm(actionFailureFile(project, jobId), { force: true });
}

async function readFailure(project: Project, jobId: string): Promise<Failure | null> {
  try {
    return JSON.parse(await readFile(actionFailureFile(project, jobId), "utf8")) as Failure;
  } catch {
    return null;
  }
}

/**
 * Called by the CLI dispatcher after a runner verb ran. Returns the exit code to report: 4 when this failure
 * blocked the job. Never throws: a problem here must not hide the command's own result.
 */
export async function trackAction(cwd: string, verb: string, args: string[], code: number, message: string, err: (s: string) => void): Promise<number> {
  if (!RUNNER_VERBS.has(verb) || args[0] === undefined) return code;
  try {
    const project = await findProject(cwd);
    const job = await resolveJob(project, args[0]);
    if (code === 0 || code === 1) {
      await clearActionFailure(project, job.id);
      return code;
    }
    if (code !== 3 && code !== 4) return code;
    // the command blocked the job itself (or it is finished): nothing to count
    if (!BLOCKABLE.includes(job.state)) {
      await clearActionFailure(project, job.id);
      return code;
    }
    const key = [verb, ...args].join(" ");
    const prev = await readFailure(project, job.id);
    if (prev?.key !== key) {
      await writeFile(actionFailureFile(project, job.id), `${JSON.stringify({ key, code, message, at: new Date().toISOString() }, null, 2)}\n`);
      return code;
    }
    await clearActionFailure(project, job.id);
    const after = await blockJob(
      project,
      job,
      `\`vost ${key}\` failed twice in a row (exit ${prev.code}, then exit ${code}), so the runner stopped asking for it:\n\n${message.trim() || "(no message)"}`,
      "Fix the cause, then answer with /vost:answer to let the runner try again, or cancel the job (/vost:cancel).",
    );
    if (after.state === "blocked") {
      err(`vost: \`vost ${key}\` failed twice in a row; job ${job.id} is blocked (see blocked.md)\n`);
      return 4;
    }
    return code;
  } catch {
    return code;
  }
}
