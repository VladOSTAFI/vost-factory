import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { refused } from "../errors.js";
import type { Project } from "../paths.js";
import type { Job } from "./schema.js";
import { jobDir, resolveJob, updateJob } from "./store.js";
import { transition, type Facts } from "./transitions.js";

export type Doc = "design" | "plan";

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
  // Full slice/task validation arrives with the plan parser; here a plan must exist and not be empty.
  return { designSha, planSha, planValid: plan.trim().length > 0 };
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

export type Approved = { job: Job; doc: Doc; sha256: string };

/** Approves whichever document is waiting, at the content it has right now. */
export async function approveDetailed(project: Project, ref: string): Promise<Approved> {
  const found = await resolveJob(project, ref);
  return approveJob(project, found);
}

export async function approveJob(project: Project, found: Job): Promise<Approved> {
  const doc: Doc | null = found.state === "design_review" ? "design" : found.state === "plan_review" ? "plan" : null;
  if (!doc) {
    throw refused(`nothing is waiting for approval: job ${found.id} is in state ${found.state}`);
  }
  const facts = await documentFacts(project, found);
  const sha256 = doc === "design" ? facts.designSha : facts.planSha;
  if (!sha256) throw refused(`${doc}.md does not exist, nothing to approve`);
  const at = new Date().toISOString();

  const job = await updateJob(project, found.id, (j) => {
    if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile; nothing was approved`);
    const approved: Job = { ...j, approvals: { ...j.approvals, [doc]: { sha256, at } } };
    return transition(approved, doc === "design" ? "plan" : "queued", facts);
  });
  return { job, doc, sha256 };
}

export async function approve(project: Project, ref: string): Promise<Job> {
  return (await approveDetailed(project, ref)).job;
}
