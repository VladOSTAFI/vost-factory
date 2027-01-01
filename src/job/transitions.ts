import { refused } from "../errors.js";
import type { Job, State } from "./schema.js";

/** What the caller knows about the world. Anything missing counts as "no". */
export type Facts = Partial<{
  /** SHA-256 of design.md / plan.md on disk now; null when the file does not exist. */
  designSha: string | null;
  planSha: string | null;
  planValid: boolean;
  slotFree: boolean;
  baselineGreen: boolean;
  /** Every slice has a gate PASS for its current commit. */
  allGatesPass: boolean;
  /** Every reviewer returned PASS. */
  reviewsPass: boolean;
  roundsLeft: boolean;
  /** All PRs are open and the stack order is verified. */
  prsOpen: boolean;
  allPrsMerged: boolean;
  /** `vost publish` in local mode checked the branches and the job finishes without GitHub. */
  localPublished: boolean;
  /** Feedback on a job that finished locally sends it back to building. */
  localFeedback: boolean;
  /** No slice has been prepared yet (a new plan would replace `slices`, so built work must not be thrown away). */
  nothingBuilt: boolean;
}>;

/**
 * SPEC section 4, plus two recovery edges: a queued (or blocked) job whose document changed after approval can be
 * sent back to design or plan (/vost:revise), and an active job whose PRs were all merged on GitHub is done.
 * `blocked` and `cancelled` have their own rules below.
 */
const EDGES: Partial<Record<State, readonly State[]>> = {
  design: ["design_review"],
  design_review: ["plan", "design"],
  plan: ["plan_review"],
  plan_review: ["queued", "plan", "design"],
  queued: ["building", "plan", "design"],
  building: ["reviewing", "done"],
  reviewing: ["publishing", "building", "done"],
  publishing: ["pr_review", "done"],
  pr_review: ["building", "done"],
  done: ["building"],
};

/** Where a blocked job can go other than back to its resume state. */
const FROM_BLOCKED: readonly State[] = ["design", "plan", "done"];

const BLOCKABLE: readonly State[] = ["queued", "building", "reviewing", "publishing"];
const FINISHED: readonly State[] = ["done", "cancelled"];

function need(ok: unknown, reason: string): void {
  if (!ok) throw refused(reason);
}

function approvalsHold(job: Job, facts: Facts): void {
  const d = job.approvals.design;
  const p = job.approvals.plan;
  need(d && facts.designSha && d.sha256 === facts.designSha, "the design approval is missing or no longer matches design.md; approve it again");
  need(p && facts.planSha && p.sha256 === facts.planSha, "the plan approval is missing or no longer matches plan.md; approve it again");
}

/** Pure: returns the job in its new state or throws `Refused` with the reason. */
export function transition(job: Job, to: State, facts: Facts): Job {
  const from = job.state;
  const next: Job = { ...job, state: to };

  if (to === "cancelled") {
    need(!FINISHED.includes(from), `job ${job.id} is finished (${from}) and cannot be cancelled`);
    return { ...next, resumeState: null };
  }
  if (from === "blocked" && FROM_BLOCKED.includes(to)) {
    if (to === "done") {
      need(facts.allPrsMerged, "not every PR is merged");
      return { ...next, resumeState: null, costBlocked: false, approvalBlocked: false };
    }
    need(facts.nothingBuilt, `job ${job.id} already built slices from the approved plan, so it cannot go back to ${to}`);
    const approvals = to === "design" ? { design: null, plan: null } : { ...job.approvals, plan: null };
    return { ...next, resumeState: null, costBlocked: false, approvalBlocked: false, approvals };
  }
  if (from === "blocked") {
    need(job.resumeState !== null, `job ${job.id} is blocked with no resume state`);
    need(to === job.resumeState, `a blocked job resumes to ${job.resumeState}, not ${to}`);
    return { ...next, resumeState: null };
  }
  if (to === "blocked") {
    need(BLOCKABLE.includes(from), `a job in ${from} cannot be blocked`);
    return { ...next, resumeState: from };
  }
  need(EDGES[from]?.includes(to), `a job cannot move from ${from} to ${to}`);

  switch (`${from}>${to}`) {
    case "design>design_review":
      need(facts.designSha, "design.md does not exist");
      break;
    case "design_review>plan": {
      const d = job.approvals.design;
      need(d && facts.designSha && d.sha256 === facts.designSha, "the design approval is missing or does not match the current design.md");
      break;
    }
    case "design_review>design":
    case "plan_review>design":
    case "queued>design":
      return { ...next, approvals: { design: null, plan: null } };
    case "plan>plan_review":
      need(facts.planValid, "plan.md is missing or invalid");
      break;
    case "plan_review>plan":
    case "queued>plan":
      return { ...next, approvals: { ...job.approvals, plan: null } };
    case "plan_review>queued":
      approvalsHold(job, facts);
      break;
    case "queued>building":
      approvalsHold(job, facts);
      need(facts.baselineGreen, "the baseline checks on the base branch have not passed");
      need(facts.slotFree, "no queue slot is free");
      break;
    case "building>reviewing":
      need(facts.allGatesPass, "not every slice has a gate PASS for its current commit");
      break;
    case "reviewing>publishing":
      need(facts.reviewsPass, "not every reviewer returned PASS");
      break;
    case "reviewing>building":
      need(facts.roundsLeft, "no review rounds left");
      return { ...next, round: job.round + 1 };
    case "publishing>pr_review":
      need(facts.prsOpen, "the PRs are not all open with a verified stack order");
      break;
    case "publishing>done":
      if (facts.localPublished) return { ...next, publishedLocally: true };
      need(facts.allPrsMerged, "not every PR is merged");
      break;
    case "pr_review>done":
    case "building>done":
    case "reviewing>done":
      need(facts.allPrsMerged, "not every PR is merged");
      break;
    case "done>building":
      need(facts.localFeedback && job.publishedLocally, "only a job finished locally can go back to building, and only through feedback");
      return { ...next, publishedLocally: false };
  }
  return next;
}
