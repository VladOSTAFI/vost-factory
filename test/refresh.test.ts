import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { leftoverWorktrees, refreshJob, refreshJobs } from "../src/refresh.js";
import { worktreePath } from "../src/worktrees.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";
import { openPrs } from "./prs.js";

cleanupAfterEach();
const opts = { gh: FAKE_GH };

describe("refresh", () => {
  it("one of three PRs merged keeps the job in pr_review", async () => {
    const t = await openPrs();
    t.setState(1, "MERGED");
    const job = (await refreshJob(t.project, await t.reload(), opts)).job;
    expect(job.state).toBe("pr_review");
    expect(job.slices.map((s) => s.state)).toEqual(["merged", "passed", "passed"]);
    expect((await t.reload()).slices[0]!.state).toBe("merged");
    expect(existsSync(worktreePath(t.project, t.job.slices[0]!))).toBe(true);
  });

  it("every PR merged moves the job to done and removes the clean worktrees", async () => {
    const t = await openPrs(2);
    t.setState(1, "MERGED");
    t.setState(2, "MERGED");
    const r = await refreshJob(t.project, await t.reload(), opts);
    expect(r.job.state).toBe("done");
    expect(r.removed).toHaveLength(2);
    expect(r.kept).toEqual([]);
    for (const s of t.job.slices) expect(existsSync(worktreePath(t.project, s))).toBe(false);
  });

  it("a PR closed without merging is reported and does not complete the job", async () => {
    const t = await openPrs(2);
    t.setState(1, "MERGED");
    t.setState(2, "CLOSED");
    const r = await refreshJob(t.project, await t.reload(), opts);
    expect(r.job.state).toBe("pr_review");
    expect(r.closed).toEqual([2]);
    expect(r.warnings.join("\n")).toContain("#2");
    expect(r.warnings.join("\n")).toContain("closed without merging");
    expect(r.job.slices.map((s) => s.state)).toEqual(["merged", "passed"]);
  });

  it("GitHub being unreachable shows the last known state with a warning", async () => {
    const t = await openPrs(2);
    t.setState(1, "MERGED");
    writeFileSync(t.gh.script, JSON.stringify([{ match: "pr view", code: 1, stderr: "error connecting to api.github.com" }]));
    const warnings: string[] = [];
    const [job] = await refreshJobs(t.project, [await t.reload()], (w) => warnings.push(w), opts);
    expect(job!.slices.map((s) => s.state)).toEqual(["passed", "passed"]);
    expect(job!.state).toBe("pr_review");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("cannot reach GitHub");
    expect((await t.reload()).slices[0]!.state).toBe("passed");
  });

  it("a dirty worktree survives completion and is listed", async () => {
    const t = await openPrs(2);
    t.setState(1, "MERGED");
    t.setState(2, "MERGED");
    const dirty = worktreePath(t.project, t.job.slices[1]!);
    writeFileSync(join(dirty, "scratch.txt"), "x\n");
    const warnings: string[] = [];
    const [job] = await refreshJobs(t.project, [await t.reload()], (w) => warnings.push(w), opts);
    expect(job!.state).toBe("done");
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(worktreePath(t.project, t.job.slices[0]!))).toBe(false);
    expect(leftoverWorktrees(t.project, job!)).toEqual([dirty]);
    expect(warnings.join("\n")).toContain(dirty);
  });

  it("a job without PRs never calls gh", async () => {
    const t = await makeProject(undefined, 1);
    const gh = fakeGh();
    await refreshJob(t.project, await t.reload(), opts);
    expect(gh.calls()).toEqual([]);
  });
});

describe("refresh of a local-mode job", () => {
  it("never calls gh and never warns, however often it runs", async () => {
    const t = await makeProject();
    const gh = fakeGh();
    const warnings: string[] = [];
    const job = await t.reload();
    expect(job.slices.every((s) => s.pr === null)).toBe(true);
    for (let i = 0; i < 3; i++) {
      const r = await refreshJob(t.project, job, { ...opts, rebaseOntoBase: true });
      expect(r.warnings).toEqual([]);
      await refreshJobs(t.project, [job], (w) => warnings.push(w), opts, () => true);
    }
    expect(gh.calls()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("leftoverWorktrees is empty for a job finished locally", async () => {
    const t = await makeProject();
    const dir = worktreePath(t.project, t.job.slices[0]!);
    mkdirSync(dir, { recursive: true });
    const done = { ...(await t.reload()), state: "done" as const };
    expect(leftoverWorktrees(t.project, done)).toEqual([dir]);
    expect(leftoverWorktrees(t.project, { ...done, publishedLocally: true })).toEqual([]);
  });
});
