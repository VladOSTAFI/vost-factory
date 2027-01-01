import { describe, expect, it } from "vitest";
import { Refused } from "../src/errors.js";
import { JobSchema, STATES, type Job, type State } from "../src/job/schema.js";
import { transition, type Facts } from "../src/job/transitions.js";

const SHA_D = "d".repeat(64);
const SHA_P = "p".repeat(64).replace(/p/g, "e");

function job(state: State, extra: Partial<Job> = {}): Job {
  return JobSchema.parse({
    schemaVersion: 1,
    id: "001-x",
    title: "x",
    source: { type: "text", ref: "t", sha256: SHA_D },
    base: "main",
    state,
    approvals: { design: { sha256: SHA_D, at: "t" }, plan: { sha256: SHA_P, at: "t" } },
    createdAt: "t",
    updatedAt: "t",
    ...extra,
  });
}

const full: Facts = {
  designSha: SHA_D,
  planSha: SHA_P,
  planValid: true,
  slotFree: true,
  baselineGreen: true,
  allGatesPass: true,
  reviewsPass: true,
  roundsLeft: true,
  prsOpen: true,
  allPrsMerged: true,
  nothingBuilt: true,
};

// SPEC section 4, written out independently of the implementation, plus the recovery edges: queued -> design/plan
// (a document changed after approval) and building/reviewing/publishing -> done (every PR merged on GitHub).
const SPEC_EDGES: Record<string, string[]> = {
  design: ["design_review"],
  design_review: ["plan", "design"],
  plan: ["plan_review"],
  plan_review: ["queued", "plan", "design"],
  queued: ["building", "plan", "design"],
  building: ["reviewing", "done"],
  reviewing: ["publishing", "building", "done"],
  publishing: ["pr_review", "done"],
  pr_review: ["building", "done"],
};
const BLOCKABLE = ["queued", "building", "reviewing", "publishing"];

describe("transition", () => {
  it("table test: every pair of states absent from SPEC section 4 is refused", () => {
    for (const from of STATES) {
      for (const to of STATES) {
        const resume = from === "blocked" ? "building" : null;
        const j = job(from, { resumeState: resume });
        let allowed = (SPEC_EDGES[from] ?? []).includes(to);
        if (to === "blocked") allowed = BLOCKABLE.includes(from);
        if (to === "cancelled") allowed = from !== "done" && from !== "cancelled";
        if (from === "blocked") allowed = ["building", "cancelled", "design", "plan", "done"].includes(to);
        if (allowed) {
          expect(() => transition(j, to, full), `${from} -> ${to}`).not.toThrow();
        } else {
          expect(() => transition(j, to, full), `${from} -> ${to}`).toThrow(Refused);
        }
      }
    }
  });

  it("blocked stores resumeState and returns to it", () => {
    const b = transition(job("building"), "blocked", {});
    expect(b.state).toBe("blocked");
    expect(b.resumeState).toBe("building");
    expect(() => transition(b, "queued", full)).toThrow(/resume/);
    const back = transition(b, "building", {});
    expect(back.state).toBe("building");
    expect(back.resumeState).toBeNull();
  });

  it("a finished job cannot be cancelled", () => {
    expect(() => transition(job("done"), "cancelled", {})).toThrow(/finished/);
    expect(() => transition(job("cancelled"), "cancelled", {})).toThrow(Refused);
    expect(transition(job("blocked", { resumeState: "queued" }), "cancelled", {}).resumeState).toBeNull();
  });

  it("refuses when the condition does not hold, with a reason", () => {
    expect(() => transition(job("design"), "design_review", { designSha: null })).toThrow(/design.md/);
    expect(() => transition(job("plan"), "plan_review", { planValid: false })).toThrow(/plan/);
    expect(() => transition(job("design_review"), "plan", { designSha: "f".repeat(64) })).toThrow(/approval/);
    expect(() => transition(job("queued"), "building", { ...full, baselineGreen: false })).toThrow(/baseline/);
    expect(() => transition(job("queued"), "building", { ...full, slotFree: false })).toThrow(/slot/);
    expect(() => transition(job("building"), "reviewing", { allGatesPass: false })).toThrow(/gate/);
    expect(() => transition(job("reviewing"), "publishing", { reviewsPass: false })).toThrow(/reviewer/);
    expect(() => transition(job("reviewing"), "building", { roundsLeft: false })).toThrow(/round/);
    expect(() => transition(job("pr_review"), "done", { allPrsMerged: false })).toThrow(/merged/);
  });

  it("revisions drop approvals; a review round increments round", () => {
    const toPlan = transition(job("plan_review"), "plan", {});
    expect(toPlan.approvals.plan).toBeNull();
    expect(toPlan.approvals.design).not.toBeNull();
    const toDesign = transition(job("plan_review"), "design", {});
    expect(toDesign.approvals).toEqual({ design: null, plan: null });
    expect(transition(job("reviewing", { round: 1 }), "building", full).round).toBe(2);
  });

  it("recovery edges: a queued or blocked job goes back to design or plan, dropping approvals; merged PRs finish any active job", () => {
    expect(transition(job("queued"), "plan", {}).approvals.plan).toBeNull();
    expect(transition(job("queued"), "design", {}).approvals).toEqual({ design: null, plan: null });
    const b = job("blocked", { resumeState: "building", approvalBlocked: true });
    expect(() => transition(b, "plan", {})).toThrow(/already built/);
    const toPlan = transition(b, "plan", { nothingBuilt: true });
    expect(toPlan).toMatchObject({ state: "plan", resumeState: null, approvalBlocked: false });
    expect(toPlan.approvals.plan).toBeNull();
    expect(transition(b, "design", { nothingBuilt: true }).approvals).toEqual({ design: null, plan: null });
    for (const from of ["building", "reviewing", "publishing"] as const) {
      expect(() => transition(job(from), "done", { allPrsMerged: false })).toThrow(/merged/);
      expect(transition(job(from), "done", { allPrsMerged: true }).state).toBe("done");
    }
    expect(() => transition(b, "done", {})).toThrow(/merged/);
    expect(transition(b, "done", { allPrsMerged: true })).toMatchObject({ state: "done", resumeState: null });
  });

  it("does not mutate its input", () => {
    const j = job("design");
    transition(j, "design_review", full);
    expect(j.state).toBe("design");
  });
});

describe("local publish edges", () => {
  it("publishing > done accepts localPublished and records it; other edges to done do not", () => {
    const r = transition(job("publishing"), "done", { localPublished: true });
    expect(r.state).toBe("done");
    expect(r.publishedLocally).toBe(true);
    expect(() => transition(job("publishing"), "done", {})).toThrow(Refused);
    for (const from of ["building", "reviewing", "pr_review"] as const) expect(() => transition(job(from), "done", { localPublished: true }), from).toThrow(Refused);
    expect(() => transition(job("blocked", { resumeState: "publishing" }), "done", { localPublished: true })).toThrow(Refused);
  });

  it("done > building needs localFeedback and publishedLocally, and clears the flag", () => {
    const r = transition(job("done", { publishedLocally: true }), "building", { localFeedback: true });
    expect(r).toMatchObject({ state: "building", publishedLocally: false });
    expect(() => transition(job("done", { publishedLocally: true }), "building", {})).toThrow(Refused);
    expect(() => transition(job("done"), "building", { localFeedback: true })).toThrow(Refused);
    expect(() => transition(job("done", { publishedLocally: true }), "cancelled", {})).toThrow(Refused);
  });
});
