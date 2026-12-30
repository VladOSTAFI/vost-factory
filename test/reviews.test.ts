import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { finishReview } from "../src/commands/review-done.js";
import { startReview } from "../src/commands/review-start.js";
import { updateJob } from "../src/job/store.js";
import { collectReviews, reviewsDir, selectReviewers } from "../src/reviews.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";

cleanupAfterEach();

async function reviewing(config: Record<string, unknown> = baseConfig(), surfaces: ("ui" | "security")[][] = [[], []]) {
  const t = await makeProject(config, surfaces.length);
  await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing", slices: j.slices.map((s, i) => ({ ...s, surfaces: surfaces[i] ?? [] })) }));
  const job = await t.reload();
  const write = (name: string, body: object | string, round = job.round + 1) => {
    const dir = reviewsDir(t.project, job, round);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.json`), typeof body === "string" ? body : JSON.stringify(body));
  };
  return { ...t, job, write };
}

const finding = (slice: number, severity: string, text = "t") => ({ slice, severity, file: "a.ts", line: 3, text });

describe("final reviewers", () => {
  it("a ui surface in any slice adds reviewer-ui", async () => {
    const t = await reviewing(baseConfig(), [[], ["ui"], []]);
    expect(selectReviewers(t.job)).toEqual(["reviewer-code", "reviewer-ui"]);
    const both = await reviewing(baseConfig(), [["security"], ["ui"]]);
    expect(selectReviewers(both.job)).toEqual(["reviewer-code", "reviewer-security", "reviewer-ui"]);
    expect(selectReviewers((await reviewing()).job)).toEqual(["reviewer-code"]);
  });

  it("waits until every selected reviewer has left a result", async () => {
    const t = await reviewing(baseConfig(), [["ui"], []]);
    t.write("reviewer-code", { verdict: "pass", findings: [] });
    expect(await collectReviews(t.project, t.job)).toEqual({ status: "waiting", missing: ["reviewer-ui"] });
  });

  it("verdict pass with an important finding is treated as changes; minor findings do not block", async () => {
    const t = await reviewing();
    t.write("reviewer-code", { verdict: "pass", findings: [finding(2, "important", "fix me"), finding(1, "minor", "rename")] });
    const r = await collectReviews(t.project, t.job);
    expect(r).toMatchObject({ status: "changes", blocking: [{ slice: 2, text: "fix me" }], minor: [{ slice: 1, text: "rename" }] });

    const u = await reviewing();
    u.write("reviewer-code", { verdict: "changes", findings: [finding(1, "minor")] });
    expect((await collectReviews(u.project, u.job)).status).toBe("pass");
  });

  it("a finding for a slice that does not exist is refused and the reviewer is asked again once", async () => {
    const t = await reviewing();
    t.write("reviewer-code", { verdict: "changes", findings: [finding(7, "critical")] });
    const first = await collectReviews(t.project, t.job);
    expect(first).toMatchObject({ status: "ask-again", reviewer: "reviewer-code" });
    expect(readFileSync(join(reviewsDir(t.project, t.job, 1), "reviewer-code.feedback.md"), "utf8")).toContain("slice(s) 7");
    expect(await collectReviews(t.project, t.job)).toEqual({ status: "waiting", missing: ["reviewer-code"] });
    t.write("reviewer-code", "not json");
    expect(await collectReviews(t.project, t.job)).toMatchObject({ status: "blocked" });
    expect((await t.reload()).state).toBe("blocked");
  });

  it("all pass: minor findings go to the ledger and the job moves to publishing", async () => {
    const t = await reviewing();
    t.write("reviewer-code", { verdict: "pass", findings: [finding(1, "minor", "rename x")] });
    const r = await finishReview(t.project, t.job);
    expect(r.job.state).toBe("publishing");
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "ledger.md"), "utf8")).toContain("slice 1, minor: a.ts:3: rename x");
  });

  it("findings move the job back to building with the slices to fix, lowest first", async () => {
    const t = await reviewing();
    t.write("reviewer-code", { verdict: "changes", findings: [finding(2, "critical", "b"), finding(1, "important", "a"), finding(2, "important", "c")] });
    const r = await finishReview(t.project, t.job);
    expect(r.job).toMatchObject({ state: "building", round: 1, pendingFixes: [1, 2] });
    expect(readFileSync(join(reviewsDir(t.project, r.job, 1), "fix-2.md"), "utf8")).toMatch(/b\n.*c/);
  });

  it("findings after round 3 with maxRounds 3 block the job and list them", async () => {
    const t = await reviewing(baseConfig({ maxRounds: 3 }));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, round: 2 }));
    const job = await t.reload();
    t.write("reviewer-code", { verdict: "changes", findings: [finding(1, "critical", "still broken")] }, 3);
    const r = await finishReview(t.project, job);
    expect(r.job.state).toBe("blocked");
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("slice 1, critical: a.ts:3: still broken");
  });

  it("no review starts while a slice is stale or a fix is pending", async () => {
    const t = await reviewing();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building", slices: j.slices.map((s) => ({ ...s, state: "stale" as const })) }));
    await expect(startReview(t.project, await t.reload())).rejects.toMatchObject({ exitCode: 3 });
  });
});
