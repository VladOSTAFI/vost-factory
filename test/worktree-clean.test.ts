import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { finishFix } from "../src/commands/fix-done.js";
import { finishReview, finishReviewer } from "../src/commands/review-done.js";
import { startReview } from "../src/commands/review-start.js";
import { finishFeedback } from "../src/feedback.js";
import { gate } from "../src/gate.js";
import { jobDir, updateJob } from "../src/job/store.js";
import { feedbackPrompt, fixPrompt, nextActions } from "../src/next.js";
import { reviewerPrompt } from "../src/prompts/reviewer.js";
import { parseConfig } from "../src/config.js";
import { reviewsDir } from "../src/reviews.js";
import { dirtyEntries, moveMisplacedReports } from "../src/worktreeClean.js";
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";

cleanupAfterEach();

const ctx = (cwd: string, stdin = "") => ({ cwd, out: () => {}, err: () => {}, stdin: async () => stdin });

/** A job with real worktrees for every slice, in the given state. */
async function withWorktrees(state: "building" | "reviewing", slices = 2, surfaces: string[] = []) {
  const t = await makeProject(baseConfig(), slices);
  for (let n = 1; n <= slices; n++) {
    await prepareSlice(t.project, await t.reload(), n);
    if (n < slices) await gate(t.project, await t.reload(), n);
  }
  if (surfaces.length > 0) await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s, i) => (i === 0 ? { ...s, surfaces: surfaces as never } : s)) }));
  await updateJob(t.project, t.job.id, (j) => ({ ...j, state }));
  const dirs = (await t.reload()).slices.map((s) => worktreePath(t.project, s));
  return { ...t, dirs };
}

const status = (dir: string) => git(dir, "status", "--porcelain");
const passJson = JSON.stringify({ verdict: "pass", findings: [] });

describe("dirtyEntries and moveMisplacedReports", () => {
  it("lists untracked and modified entries per open worktree, nothing when clean", async () => {
    const t = await withWorktrees("building");
    expect(await dirtyEntries(t.project, await t.reload())).toEqual([]);
    writeFileSync(join(t.dirs[0]!, "scratch.txt"), "x\n");
    mkdirSync(join(t.dirs[1]!, "coverage"));
    writeFileSync(join(t.dirs[1]!, "coverage", "lcov.info"), "x\n");
    const d = await dirtyEntries(t.project, await t.reload());
    expect(d.map((x) => x.slice)).toEqual([1, 2]);
    expect(d[0]!.entries).toEqual(["?? scratch.txt"]);
    expect(d[1]!.entries).toEqual(["?? coverage/lcov.info"]);
  });

  it("leaves a misplaced report alone when the target exists", async () => {
    const t = await withWorktrees("reviewing");
    const job = await t.reload();
    const dir = reviewsDir(t.project, job, 1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reviewer-code.md"), "real\n");
    writeFileSync(join(t.dirs[1]!, "reviewer-code.md"), "stray\n");
    expect(await moveMisplacedReports(t.project, job, ["reviewer-code"])).toEqual([]);
    expect(readFileSync(join(dir, "reviewer-code.md"), "utf8")).toBe("real\n");
    expect(existsSync(join(t.dirs[1]!, "reviewer-code.md"))).toBe(true);
  });
});

describe("review-start", () => {
  it("blocks on a dirty worktree before the review, naming no reviewer, and resumes to building", async () => {
    const t = await withWorktrees("building");
    expect((await gate(t.project, await t.reload(), 2)).verdict).toBe("pass");
    writeFileSync(join(t.dirs[0]!, "scratch.txt"), "x\n");
    const job = await startReview(t.project, await t.reload());
    expect(job).toMatchObject({ state: "blocked", resumeState: "building" });
    const md = readFileSync(join(jobDir(t.project, t.job.id), "blocked.md"), "utf8");
    expect(md).toContain("scratch.txt");
    expect(md).toContain("remove or gitignore");
    expect(md).not.toContain("reviewer-");
    // removed, answered: the review starts
    git(t.dirs[0]!, "clean", "-fdq");
    expect(await main(["answer", t.job.id], ctx(t.repo, "removed"))).toBe(0);
    expect((await startReview(t.project, await t.reload())).state).toBe("reviewing");
  });
});

describe("review-done --reviewer", () => {
  it("moves misplaced reports out of the worktree root and commits nothing", async () => {
    const t = await withWorktrees("reviewing", 2, ["ui"]);
    const before = git(t.dirs[1]!, "log", "--oneline");
    writeFileSync(join(t.dirs[1]!, "reviewer-ui.md"), "# report\n");
    writeFileSync(join(t.dirs[1]!, "reviewer-ui.json"), passJson);
    const r = await finishReviewer(t.project, await t.reload(), "reviewer-ui");
    // reviewer-code still has no result: the round waits
    expect(r).toMatchObject({ outcome: { status: "waiting", missing: ["reviewer-code"] } });
    const dir = reviewsDir(t.project, await t.reload(), 1);
    expect(readFileSync(join(dir, "reviewer-ui.md"), "utf8")).toBe("# report\n");
    expect(readFileSync(join(dir, "reviewer-ui.json"), "utf8")).toBe(passJson);
    expect(status(t.dirs[1]!)).toBe("");
    expect(git(t.dirs[1]!, "log", "--oneline")).toBe(before);
    const ledger = readFileSync(join(jobDir(t.project, t.job.id), "ledger.md"), "utf8");
    expect(ledger).toContain(`Moved misplaced report ${join(t.dirs[1]!, "reviewer-ui.md")} to ${join(dir, "reviewer-ui.md")}`);
  });

  it("a missing result is asked for once (exit 1, retry marker and feedback), then blocks (exit 4)", async () => {
    const t = await withWorktrees("reviewing");
    const dir = reviewsDir(t.project, await t.reload(), 1);
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-code"], ctx(t.repo))).toBe(1);
    expect(existsSync(join(dir, "reviewer-code.retry"))).toBe(true);
    expect(readFileSync(join(dir, "reviewer-code.feedback.md"), "utf8")).toContain(`no result file at ${join(dir, "reviewer-code.json")}`);
    expect((await t.reload()).state).toBe("reviewing");
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-code"], ctx(t.repo))).toBe(4);
    expect((await t.reload()).state).toBe("blocked");
  });

  it("the retry marker is shared with invalid files: a missing result, then an invalid one, blocks", async () => {
    const t = await withWorktrees("reviewing");
    const dir = reviewsDir(t.project, await t.reload(), 1);
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-code"], ctx(t.repo))).toBe(1);
    writeFileSync(join(dir, "reviewer-code.json"), "not json");
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-code"], ctx(t.repo))).toBe(4);
    expect((await t.reload()).state).toBe("blocked");
  });

  it("exit 0 with no change when the job moved on or the name is not a reviewer of the round", async () => {
    const t = await withWorktrees("reviewing");
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-ui"], ctx(t.repo))).toBe(0);
    expect((await t.reload()).state).toBe("reviewing");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "publishing" }));
    expect(await main(["review-done", t.job.id, "--reviewer", "reviewer-code"], ctx(t.repo))).toBe(0);
    expect((await t.reload()).state).toBe("publishing");
    expect(existsSync(reviewsDir(t.project, await t.reload(), 1))).toBe(false);
  });

  it("the last reviewer finishing evaluates the round; the worktrees are clean after a pass", async () => {
    const t = await withWorktrees("reviewing");
    const dir = reviewsDir(t.project, await t.reload(), 1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reviewer-code.json"), passJson);
    const r = await finishReviewer(t.project, await t.reload(), "reviewer-code");
    expect(r).toMatchObject({ outcome: { status: "pass" }, job: { state: "publishing" } });
    for (const d of t.dirs) expect(status(d)).toBe("");
  });
});

describe("review-done dirt check", () => {
  it("blocks on an untracked file left by a reviewer, lists it, and proceeds once it is removed and answered", async () => {
    const t = await withWorktrees("reviewing");
    const dir = reviewsDir(t.project, await t.reload(), 1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reviewer-code.json"), passJson);
    mkdirSync(join(t.dirs[0]!, "coverage"));
    writeFileSync(join(t.dirs[0]!, "coverage", "lcov.info"), "x\n");
    const r = await finishReview(t.project, await t.reload());
    expect(r.job.state).toBe("blocked");
    expect(r.outcome.status).toBe("blocked");
    expect(readFileSync(join(dir, "worktree-dirt.md"), "utf8")).toContain("coverage/lcov.info");
    expect(readFileSync(join(dir, "worktree-dirt.md"), "utf8")).toContain("reviewer-code");
    expect(readFileSync(join(jobDir(t.project, t.job.id), "blocked.md"), "utf8")).toContain("coverage/lcov.info");
    // still dirty after an answer: blocks again
    expect(await main(["answer", t.job.id], ctx(t.repo, "kept"))).toBe(0);
    expect((await finishReview(t.project, await t.reload())).job.state).toBe("blocked");
    git(t.dirs[0]!, "clean", "-fdq");
    expect(await main(["answer", t.job.id], ctx(t.repo, "removed"))).toBe(0);
    expect((await finishReview(t.project, await t.reload())).job.state).toBe("publishing");
  });

  it("plain review-done moves a misplaced json that counts as the result", async () => {
    const t = await withWorktrees("reviewing");
    writeFileSync(join(t.dirs[1]!, "reviewer-code.json"), passJson);
    expect((await finishReview(t.project, await t.reload())).job.state).toBe("publishing");
    expect(status(t.dirs[1]!)).toBe("");
  });
});

describe("feedback-done", () => {
  async function feedbackJob() {
    const t = await withWorktrees("building");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, pendingFeedback: true, feedbackCycle: 1 }));
    return t;
  }
  const json = JSON.stringify({ verdict: "changes", findings: [{ slice: 1, severity: "important", file: "a.ts", text: "rename" }] });

  it("a missing feedback-1.json is asked for once, then blocks", async () => {
    const t = await feedbackJob();
    const a = await finishFeedback(t.project, await t.reload());
    expect(a.status).toBe("ask-again");
    expect(existsSync(join(jobDir(t.project, t.job.id), "feedback-1.retry"))).toBe(true);
    expect(readFileSync(join(jobDir(t.project, t.job.id), "feedback-1.feedback.md"), "utf8")).toContain("no result file at");
    const b = await finishFeedback(t.project, await t.reload());
    expect(b.status).toBe("blocked");
    expect(b.job.state).toBe("blocked");
  });

  it("dirt blocks before any fix brief is written", async () => {
    const t = await feedbackJob();
    writeFileSync(join(jobDir(t.project, t.job.id), "feedback-1.json"), json);
    writeFileSync(join(t.dirs[1]!, "scratch.txt"), "x\n");
    const r = await finishFeedback(t.project, await t.reload());
    expect(r.status).toBe("blocked");
    expect(readFileSync(join(jobDir(t.project, t.job.id), "blocked.md"), "utf8")).toContain("scratch.txt");
    expect(existsSync(join(reviewsDir(t.project, await t.reload(), 0), "fix-1.md"))).toBe(false);
  });

  it("a clean tree writes the fix brief", async () => {
    const t = await feedbackJob();
    writeFileSync(join(jobDir(t.project, t.job.id), "feedback-1.json"), json);
    expect((await finishFeedback(t.project, await t.reload())).status).toBe("fix");
  });
});

describe("fix-done report", () => {
  it("commits without a report file are refused once, then block", async () => {
    const t = await withWorktrees("building");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, round: 1, pendingFixes: [1] }));
    writeFileSync(join(t.dirs[0]!, "f.txt"), "fix\n");
    git(t.dirs[0]!, "add", "-A");
    git(t.dirs[0]!, "commit", "-q", "-m", "fix");
    await expect(finishFix(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3, message: expect.stringContaining("no report file") });
    await expect(finishFix(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 4 });
    expect((await t.reload()).state).toBe("blocked");
  });
});

describe("prompts and actions", () => {
  it("reviewer actions carry the --reviewer after step and every reviewer, fix and feedback prompt says never in the worktree", async () => {
    const t = await withWorktrees("reviewing", 2, ["ui", "security"]);
    const job = await t.reload();
    const env = { project: t.project };
    const actions = nextActions([job], parseConfig(baseConfig()), [], env);
    expect(actions.map((a) => (a as { after?: string[] }).after)).toEqual([
      ["review-done", job.id, "--reviewer", "reviewer-code"],
      ["review-done", job.id, "--reviewer", "reviewer-security"],
      ["review-done", job.id, "--reviewer", "reviewer-ui"],
    ]);
    for (const a of actions) expect((a as { prompt: string }).prompt).toContain("never in the worktree");
    expect(fixPrompt(env, job, job.slices[0]!)).toContain("never in the worktree");
    expect(feedbackPrompt(env, { ...job, feedbackCycle: 1 })).toContain("never in the worktree");
    expect(reviewerPrompt(env, job, "reviewer-code")).toContain("never in the worktree");
  });
});
