import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { blocked, refused } from "../errors.js";
import { pendingProtectedFile, type ProtectedChange } from "../gate.js";
import { parsePlan } from "../plan/parse.js";
import type { Project } from "../paths.js";
import { blockJob } from "./blocking.js";
import type { Job } from "./schema.js";
import { jobDir, updateJob } from "./store.js";
import { transition, type Facts } from "./transitions.js";

export type Doc = "design" | "plan";

export const FAST_PATH_OFF = "this plan uses the fast path, but fastPath is false in .vost/config.json";

/** Refuses a fast job or plan while the config keeps the fast path off. */
export async function requireFastPathAllowed(project: Project, fast: boolean): Promise<void> {
  if (fast && !(await loadConfig(project)).config.fastPath) throw refused(FAST_PATH_OFF);
}

const planIsFast = async (project: Project, job: Job): Promise<boolean> => {
  const parsed = parsePlan(await readFile(docPath(project, job, "plan"), "utf8").catch(() => ""));
  return !Array.isArray(parsed) && parsed.slices.some((s) => s.fast === true);
};

export async function sha256File(file: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

export const docPath = (project: Project, job: Job, doc: Doc) => join(jobDir(project, job.id), `${doc}.md`);

/** The document hashes on disk now, plus whether plan.md is usable. */
export async function documentFacts(project: Project, job: Job): Promise<Facts & { designSha: string | null; planSha: string | null }> {
  const designSha = await sha256File(docPath(project, job, "design"));
  const planSha = await sha256File(docPath(project, job, "plan"));
  const plan = await readFile(docPath(project, job, "plan"), "utf8").catch(() => "");
  return { designSha, planSha, planValid: plan.trim().length > 0 && !Array.isArray(parsePlan(plan)) };
}

/**
 * An approval counts only while the document still has the approved SHA-256.
 * The plan was approved against a design, so it is also void when the design changed.
 */
export async function approvalsValid(job: Job, project: Project): Promise<{ design: boolean; plan: boolean }> {
  const f = await documentFacts(project, job);
  const design = job.approvals.design !== null && f.designSha === job.approvals.design.sha256;
  const plan = design && job.approvals.plan !== null && f.planSha === job.approvals.plan.sha256;
  return { design, plan };
}

export type Approved = { job: Job; doc: Doc | "protected"; sha256: string; paths?: string[]; more?: string };

/** A job blocked by a protected change: allow exactly those files at exactly those contents. */
async function approveProtected(project: Project, found: Job): Promise<Approved> {
  const file = pendingProtectedFile(project, found.id);
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) throw refused(`job ${found.id} is blocked, but not by a protected change; answer it with /vost:answer`);
  const { changes } = JSON.parse(text) as { changes: ProtectedChange[] };
  const job = await updateJob(project, found.id, (j) => {
    if (j.state !== "blocked" || j.resumeState === null) throw refused(`job ${j.id} is no longer blocked`);
    const kept = j.allowedProtected.filter((a) => !changes.some((c) => c.path === a.path));
    return { ...transition({ ...j, allowedProtected: [...kept, ...changes] }, j.resumeState, {}), approvalBlocked: false };
  });
  await rm(file, { force: true });
  return { job, doc: "protected", sha256: "", paths: changes.map((c) => c.path) };
}

/** True when a queued job, or a job blocked because a document changed, waits for a new approval. */
export async function needsReapproval(project: Project, job: Job): Promise<boolean> {
  if (job.state !== "queued" && !(job.state === "blocked" && job.approvalBlocked)) return false;
  if (job.state === "blocked") return true;
  const v = await approvalsValid(job, project);
  return !(v.design && v.plan);
}

/**
 * A queued job, or one blocked because design.md or plan.md changed after approval: approves the first document
 * whose approval no longer holds, at its current content (a new design approval also voids the plan's, so a
 * second /vost:approve approves the plan). When both hold again a blocked job resumes where it stopped.
 */
async function reapprove(project: Project, found: Job): Promise<Approved> {
  const facts = await documentFacts(project, found);
  const valid = await approvalsValid(found, project);
  const doc: Doc | null = !valid.design ? "design" : !valid.plan ? "plan" : null;
  if (doc === null && found.state === "queued") throw refused(`nothing is waiting for approval: both approvals of job ${found.id} match its documents`);
  const sha256 = doc === null ? (found.approvals.plan?.sha256 ?? "") : doc === "design" ? facts.designSha : facts.planSha;
  if (doc !== null && !sha256) throw refused(`${doc}.md does not exist, nothing to approve`);
  if (doc === "plan" && !facts.planValid) throw refused("plan.md is invalid; send it back with /vost:revise instead");
  if (doc === "plan") await requireFastPathAllowed(project, await planIsFast(project, found));
  const at = new Date().toISOString();
  const job = await updateJob(project, found.id, (j) => {
    if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile; nothing was approved`);
    let approvals = j.approvals;
    if (doc === "design") approvals = { design: { sha256: sha256!, at }, plan: null };
    if (doc === "plan") approvals = { ...approvals, plan: { sha256: sha256!, at } };
    const holds = approvals.design?.sha256 === facts.designSha && approvals.plan?.sha256 === facts.planSha;
    const approved: Job = { ...j, approvals };
    if (holds && j.state === "blocked" && j.resumeState !== null) return { ...transition(approved, j.resumeState, {}), approvalBlocked: false };
    return approved;
  });
  const more = job.approvals.plan === null ? `The plan was approved against the old design, so plan.md needs a new approval too: run /vost:approve ${job.id} again.` : undefined;
  return { job, doc: doc ?? "plan", sha256: sha256 ?? "", ...(more ? { more } : {}) };
}

export async function approveJob(project: Project, found: Job): Promise<Approved> {
  if (found.state === "blocked" && existsSync(pendingProtectedFile(project, found.id))) return approveProtected(project, found);
  if (await needsReapproval(project, found)) return reapprove(project, found);
  if (found.state === "blocked") return approveProtected(project, found);
  const doc: Doc | null = found.state === "design_review" ? "design" : found.state === "plan_review" ? "plan" : null;
  if (!doc) {
    throw refused(`nothing is waiting for approval: job ${found.id} is in state ${found.state}`);
  }
  const facts = await documentFacts(project, found);
  const sha256 = doc === "design" ? facts.designSha : facts.planSha;
  if (!sha256) throw refused(`${doc}.md does not exist, nothing to approve`);
  if (doc === "plan") await requireFastPathAllowed(project, await planIsFast(project, found));
  const at = new Date().toISOString();

  const job = await updateJob(project, found.id, (j) => {
    if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile; nothing was approved`);
    const approved: Job = { ...j, approvals: { ...j.approvals, [doc]: { sha256, at } } };
    return transition(approved, doc === "design" ? "plan" : "queued", facts);
  });
  return { job, doc, sha256 };
}

/**
 * SPEC section 18: a command that builds (prepare, slice-done, gate, fix-done, start) runs only in its state and
 * only while both approvals match the documents on disk. A document changed after approval blocks the job
 * (`approvalBlocked`); /vost:approve approves the changed document again, /vost:revise sends it back.
 */
export async function requireApproved(project: Project, job: Job, states: readonly Job["state"][], what: string): Promise<void> {
  if (!states.includes(job.state)) throw refused(`${what} refused: job ${job.id} is in state ${job.state}, not ${states.join(" or ")}`);
  const valid = await approvalsValid(job, project);
  if (valid.design && valid.plan) return;
  const which = !valid.design ? "design.md" : "plan.md";
  await blockJob(
    project,
    job,
    `design.md/plan.md changed after approval: ${which} of job ${job.id} no longer matches the approved version, so nothing more is built.`,
    `Run /vost:approve ${job.id} to approve the changed document again (a changed design.md also needs the plan approved again), or /vost:revise ${job.id} to send it back for changes.`,
    { approvalBlocked: true },
  );
  throw blocked(`design.md/plan.md changed after approval; job ${job.id} is blocked until /vost:approve`);
}
