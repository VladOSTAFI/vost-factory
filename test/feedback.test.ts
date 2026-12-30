import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { finishFix } from "../src/commands/fix-done.js";
import { finishReview } from "../src/commands/review-done.js";
import { startReview } from "../src/commands/review-start.js";
import { parseConfig } from "../src/config.js";
import { finishFeedback, startFeedback } from "../src/feedback.js";
import { gate } from "../src/gate.js";
import { jobDir, resolveJob, updateJob } from "../src/job/store.js";
import { nextActions, type NextEnv } from "../src/next.js";
import { publish } from "../src/publish.js";
import { needsRestack, restack } from "../src/restack.js";
import { reviewsDir } from "../src/reviews.js";
import { initStack, syncStack } from "../src/stack.js";
import { worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach } from "./factory.js";
import { FAKE_GH } from "./fakegh.js";
import { git } from "./helpers.js";
import { openPrs } from "./prs.js";

cleanupAfterEach();
const opts = { gh: FAKE_GH };

/** Three open PRs on a real stack; `squash(n)` squash-merges slice n's change into main like GitHub does and marks its PR merged. */
async function stacked(slices = 3) {
  const t = await openPrs(slices);
  await initStack(t.project, await t.reload(), opts);
  const dirs = t.job.slices.map((s) => worktreePath(t.project, s));
  const squash = (n: number) => {
    // `git merge --squash` needs main checked out: the main checkout is on it
    git(t.repo, "merge", "--squash", `feature/s${n}`);
    git(t.repo, "commit", "-q", "-m", `squashed slice ${n} (#${n})`);
    t.setState(n, "MERGED");
  };
  return { ...t, dirs, squash };
}

const env = (t: { project: NextEnv["project"] }): NextEnv => ({ project: t.project, pluginRoot: "/plugin" });

describe("syncStack", () => {
  it("diverged is returned when sync exits 0 without changes and the chains differ", async () => {
    const t = await stacked();
    // a commit on slice 1 that slices 2 and 3 do not contain: the chain is broken, and the fake sync (like gh-stack) exits 0 and does nothing
    writeFileSync(join(t.dirs[0]!, "late.txt"), "late\n");
    git(t.dirs[0]!, "add", "-A");
    git(t.dirs[0]!, "commit", "-q", "-m", "late");
    const r = await syncStack(t.project, await t.reload(), opts);
    expect(r).toEqual({ status: "diverged", changed: false });
    expect(t.gh.calls().some((c) => c.args[0] === "stack" && c.args[1] === "sync")).toBe(true);
  });

  it("an unchanged consistent stack is synced", async () => {
    const t = await stacked();
    expect(await syncStack(t.project, await t.reload(), opts)).toEqual({ status: "synced", changed: false });
  });

  it("a local branch and its remote branch that went different ways are diverged", async () => {
    const t = await stacked(2);
    const remote = join(t.repo, "..", `${t.project.name}-remote.git`);
    git(t.repo, "init", "-q", "--bare", remote);
    git(t.repo, "remote", "add", "origin", remote);
    git(t.repo, "push", "-q", "origin", "feature/s1");
    writeFileSync(join(t.dirs[0]!, "x.txt"), "x\n");
    git(t.dirs[0]!, "add", "-A");
    git(t.dirs[0]!, "commit", "-q", "-m", "local");
    // restack so the local chain is fine; only the remote differs
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 1 ? { ...s, headCommit: git(t.dirs[0]!, "rev-parse", "HEAD") } : s)) }));
    await restack(t.project, await t.reload(), 1, undefined, opts);
    const other = git(t.repo, "commit-tree", "-m", "other", `${git(t.repo, "rev-parse", "feature/s1~1")}^{tree}`, "-p", git(t.repo, "rev-parse", "feature/s1~1"));
    git(t.repo, "update-ref", "refs/remotes/origin/feature/s1", other);
    expect((await syncStack(t.project, await t.reload(), opts)).status).toBe("diverged");
  });

  it("exit 3 is a conflict", async () => {
    const t = await stacked();
    writeFileSync(t.gh.script, JSON.stringify([{ match: "stack sync", code: 3, stderr: "conflict" }]));
    expect((await syncStack(t.project, await t.reload(), opts)).status).toBe("conflict");
  });
});

describe("feedback", () => {
  it("after slice 1 is squash-merged, slices 2 and 3 are rebased onto the base and gated again", async () => {
    const t = await stacked();
    t.squash(1);
    const mainTip = git(t.repo, "rev-parse", "main");
    const r = await startFeedback(t.project, await t.reload(), "please rename the helper", null, opts);
    expect(r.job.state).toBe("building");
    expect(r.job.pendingFeedback).toBe(true);
    expect(r.job.feedbackCycle).toBe(1);
    expect(r.job.round).toBe(0);
    expect(r.job.slices.map((s) => s.state)).toEqual(["merged", "stale", "stale"]);
    // the open slices sit on the squash commit, not on the old slice 1 commits
    for (const d of [t.dirs[1]!, t.dirs[2]!]) {
      git(d, "merge-base", "--is-ancestor", "main", "HEAD");
      expect(readFileSync(join(d, "f1.txt"), "utf8")).toBe("1\n");
    }
    expect(git(t.dirs[1]!, "rev-parse", "HEAD~1")).toBe(mainTip);
    expect(r.job.slices[1]!.parentCommit).toBe(mainTip);
    expect(r.job.slices[1]!.headCommit).toBe(git(t.dirs[1]!, "rev-parse", "HEAD"));
    expect(r.job.slices[2]!.parentCommit).toBe(r.job.slices[1]!.headCommit);
    expect(needsRestack(r.job)).toBeNull();
    expect(readFileSync(join(jobDir(t.project, t.job.id), "feedback-1.md"), "utf8")).toContain("please rename the helper");
    // gated again
    for (const n of [2, 3]) expect((await gate(t.project, await resolveJob(t.project, t.job.id), n)).verdict).toBe("pass");
    expect((await resolveJob(t.project, t.job.id)).slices.map((s) => s.state)).toEqual(["merged", "passed", "passed"]);
  });

  it("feedback about a merged slice goes to the lowest open slice", async () => {
    const t = await stacked();
    t.squash(1);
    const r = await startFeedback(t.project, await t.reload(), "slice 1 needs a better name", 1, opts);
    expect(r.routedTo).toBe(2);
    const file = readFileSync(join(jobDir(t.project, t.job.id), "feedback-1.md"), "utf8");
    expect(file).toContain("already merged");
    expect(file).toContain("slice 2, the lowest open slice");
    // the reviewer is told, and a finding it still attributes to the merged slice lands on slice 2
    const cfg = parseConfig(baseConfig());
    const [action] = nextActions([r.job], cfg, [], env(t));
    expect(action).toMatchObject({ kind: "agent", agent: "vost:reviewer-code", after: ["feedback-done", t.job.id] });
    expect((action as { prompt: string }).prompt).toContain("lowest open slice, 2");
    expect((action as { prompt: string }).prompt).toContain("feedback-1.md");
    writeFileSync(join(jobDir(t.project, t.job.id), "feedback-1.json"), JSON.stringify({ verdict: "changes", findings: [{ slice: 1, severity: "important", file: "f1.txt", text: "rename" }] }));
    const done = await finishFeedback(t.project, await t.reload());
    expect(done.status).toBe("fix");
    expect(done.slices).toEqual([2]);
    expect(done.job.pendingFixes).toEqual([2]);
    expect(done.job.pendingFeedback).toBe(false);
    expect(existsSync(join(reviewsDir(t.project, done.job, 0), "fix-2.md"))).toBe(true);
    expect(reviewsDir(t.project, done.job, 0)).toContain("feedback-1");
  });

  it("feedback with every PR merged is refused with advice to create a new job", async () => {
    const t = await stacked(2);
    t.squash(1);
    t.squash(2);
    await expect(startFeedback(t.project, await t.reload(), "one more thing", null, opts)).rejects.toThrow(/create a new job/);
    expect((await t.reload()).state).toBe("done");
    expect(existsSync(join(jobDir(t.project, t.job.id), "feedback-1.md"))).toBe(false);
    // asking again for the finished job gives the same advice
    await expect(startFeedback(t.project, await t.reload(), "again", null, opts)).rejects.toThrow(/\/vost:new/);
  });

  it("a diverged stack keeps the job in pr_review and tells the user", async () => {
    const t = await stacked();
    writeFileSync(join(t.dirs[0]!, "late.txt"), "late\n");
    git(t.dirs[0]!, "add", "-A");
    git(t.dirs[0]!, "commit", "-q", "-m", "late");
    await expect(startFeedback(t.project, await t.reload(), "x", null, opts)).rejects.toMatchObject({ exitCode: 4 });
    expect((await t.reload()).state).toBe("pr_review");
  });

  it("is refused outside pr_review", async () => {
    const t = await stacked();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building" }));
    await expect(startFeedback(t.project, await t.reload(), "x", null, opts)).rejects.toMatchObject({ exitCode: 3 });
  });

  it("an invalid reviewer result is asked for again once, then blocks; no findings blocks", async () => {
    const t = await stacked(2);
    await startFeedback(t.project, await t.reload(), "x", null, opts);
    const file = join(jobDir(t.project, t.job.id), "feedback-1.json");
    expect((await finishFeedback(t.project, await t.reload())).status).toBe("waiting");
    writeFileSync(file, "not json");
    expect((await finishFeedback(t.project, await t.reload())).status).toBe("ask-again");
    expect(existsSync(join(jobDir(t.project, t.job.id), "feedback-1.feedback.md"))).toBe(true);
    writeFileSync(file, JSON.stringify({ verdict: "pass", findings: [] }));
    const none = await finishFeedback(t.project, await t.reload());
    expect(none.status).toBe("blocked");
    expect(none.job.state).toBe("blocked");
    // the user's answer reaches the next reviewer run: the prompt points at blocked.md, which now ends with the answer
    writeFileSync(join(t.repo, "ans.md"), "Rename the exported helper to buildCsv in slice 2.\n");
    expect(await main(["answer", t.job.id, "--text-file", join(t.repo, "ans.md")], { cwd: t.repo, out: () => undefined, err: () => undefined })).toBe(0);
    const back = await t.reload();
    expect(back).toMatchObject({ state: "building", pendingFeedback: true });
    const [action] = nextActions([back], parseConfig(baseConfig()), [], env(t));
    const blockedMd = join(jobDir(t.project, t.job.id), "blocked.md");
    expect((action as { prompt: string }).prompt).toContain(blockedMd);
    expect(readFileSync(blockedMd, "utf8")).toMatch(/## Answer[\s\S]*buildCsv/);
    expect(existsSync(file)).toBe(false);
  });

  it("a gh stack failure other than a conflict exits 4 with advice and leaves the job in pr_review", async () => {
    const t = await stacked(2);
    writeFileSync(t.gh.script, JSON.stringify([{ match: "stack sync", code: 4, stderr: "network down" }]));
    await expect(startFeedback(t.project, await t.reload(), "x", null, opts)).rejects.toMatchObject({ exitCode: 4, message: expect.stringContaining("send the feedback again") });
    expect((await t.reload()).state).toBe("pr_review");
  });

  it("the whole loop: findings, fix, restack, gate, review, and publish updates the same PRs", async () => {
    const t = await stacked();
    t.squash(1);
    await startFeedback(t.project, await t.reload(), "tidy slice 2", null, opts);
    writeFileSync(join(jobDir(t.project, t.job.id), "feedback-1.json"), JSON.stringify({ verdict: "changes", findings: [{ slice: 2, severity: "important", file: "f2.txt", text: "tidy" }] }));
    await finishFeedback(t.project, await t.reload());
    // the agent fixes slice 2
    writeFileSync(join(t.dirs[1]!, "f2.txt"), "tidied\n");
    git(t.dirs[1]!, "add", "-A");
    git(t.dirs[1]!, "commit", "-q", "-m", "tidy");
    await finishFix(t.project, await t.reload(), 2);
    expect((await t.reload()).pendingFixes).toEqual([]);
    expect(needsRestack(await t.reload())).toBe(2);
    expect(await restack(t.project, await t.reload(), 2, undefined, opts)).toEqual({ status: "done" });
    for (const n of [2, 3]) await gate(t.project, await t.reload(), n);
    await startReview(t.project, await t.reload());
    const reviewing = await t.reload();
    mkdirSync(reviewsDir(t.project, reviewing, 1), { recursive: true });
    writeFileSync(join(reviewsDir(t.project, reviewing, 1), "reviewer-code.json"), JSON.stringify({ verdict: "pass", findings: [] }));
    expect((await finishReview(t.project, reviewing)).job.state).toBe("publishing");
    const before = t.gh.prs().map((p) => p.number);
    const job = await publish(t.project, await t.reload(), opts);
    expect(job.state).toBe("pr_review");
    expect(t.gh.prs().map((p) => p.number)).toEqual(before);
    expect(t.gh.prs().find((p) => p.number === 2)!.baseRefName).toBe("main");
    expect(t.gh.prs().find((p) => p.number === 3)!.baseRefName).toBe("feature/s2");
    expect(t.gh.prs().every((p) => p.isDraft)).toBe(true);
    expect(job.slices.map((s) => s.state)).toEqual(["merged", "passed", "passed"]);
  });
});

describe("vost feedback (CLI)", () => {
  async function cli(t: { repo: string }, args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(args, { cwd: t.repo, out: (s) => void out.push(s), err: (s) => void err.push(s), stdin: async () => "" });
    return { code, out: out.join(""), err: err.join("") };
  }

  it("reads the text from a file, never from arguments", async () => {
    const t = await stacked(2);
    process.env.VOST_GH = FAKE_GH;
    try {
      const file = join(t.repo, "fb.md");
      writeFileSync(file, "backticks `x` and $(touch pwned) and \"quotes\"\n");
      const r = await cli(t, ["feedback", t.job.id, "--text-file", file, "--json"]);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toMatchObject({ state: "building", feedback: 1 });
      expect(readFileSync(join(jobDir(t.project, t.job.id), "feedback-1.md"), "utf8")).toContain("$(touch pwned)");
      expect(existsSync(join(t.repo, "pwned"))).toBe(false);
      expect((await cli(t, ["feedback", t.job.id, "--text-file", file])).code).toBe(3);
    } finally {
      delete process.env.VOST_GH;
    }
  });

  it("status refreshes first and warns, without failing, when GitHub is unreachable", async () => {
    const t = await stacked(2);
    process.env.VOST_GH = FAKE_GH;
    try {
      t.setState(1, "MERGED");
      const ok = await cli(t, ["status", t.job.id]);
      expect(ok.out).toContain("slice 1  merged");
      writeFileSync(t.gh.script, JSON.stringify([{ match: "pr view", code: 1, stderr: "no route to host" }]));
      const down = await cli(t, ["status"]);
      expect(down.code).toBe(0);
      expect(down.err).toContain("warning: cannot reach GitHub");
      expect(down.out).toContain("pr_review");
    } finally {
      delete process.env.VOST_GH;
    }
  });

  it("next refreshes first: a merged last PR completes the job", async () => {
    const t = await stacked(1);
    process.env.VOST_GH = FAKE_GH;
    try {
      t.setState(1, "MERGED");
      const r = await cli(t, ["next", "--json"]);
      expect(r.code).toBe(0);
      expect((await t.reload()).state).toBe("done");
    } finally {
      delete process.env.VOST_GH;
    }
  });
});
