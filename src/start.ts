import { join } from "node:path";
import { baseline } from "./baseline.js";
import { resolveSettings } from "./settings.js";
import { loadConfig } from "./config.js";
import { blocked, refused } from "./errors.js";
import { documentFacts, FAST_PATH_OFF, requireApproved } from "./job/approvals.js";
import type { Job } from "./job/schema.js";
import { listJobs, resolveJob, updateJob } from "./job/store.js";
import { transition } from "./job/transitions.js";
import { withLock } from "./lock.js";
import type { Project } from "./paths.js";

const HOLDS_SLOT = ["building", "reviewing", "publishing"];

/**
 * queued -> building. Takes a queue slot, checks both approvals against the files on disk and
 * the baseline on the base branch. A red baseline blocks the job (baseline() records that).
 */
export async function startJob(project: Project, found: Job): Promise<Job> {
  if (found.state !== "queued") throw refused(`job ${found.id} is in state ${found.state}, not queued`);
  const { config } = await loadConfig(project);
  if (found.fast && !config.fastPath) throw refused(FAST_PATH_OFF);
  const slots = async () => (await listJobs(project)).filter((j) => j.id !== found.id && HOLDS_SLOT.includes(j.state)).length;
  if ((await slots()) >= config.concurrency) throw refused(`no queue slot is free (concurrency ${config.concurrency})`);

  // the approvals are checked first: an edited document blocks the job before any baseline work
  await requireApproved(project, found, ["queued"], `vost start ${found.id}`);
  const facts = await documentFacts(project, found);
  const result = await baseline(project, found);
  if (result.verdict !== "pass") throw blocked(`the baseline checks on ${found.base} did not pass; job ${found.id} is blocked`);

  return withLock(join(project.vostDir, "slots.lock"), async () => {
    const slotFree = (await slots()) < config.concurrency;
    return updateJob(project, found.id, (j) => {
      if (j.state !== "queued") throw refused(`job ${j.id} changed to ${j.state} meanwhile`);
      return { ...transition(j, "building", { ...facts, baselineGreen: true, slotFree }), settings: resolveSettings(config) };
    });
  });
}

export const startById = async (project: Project, ref: string) => startJob(project, await resolveJob(project, ref));
