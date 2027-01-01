import { startReview } from "../src/commands/review-start.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { finishFix } from "../src/commands/fix-done.js";
import { finishReview } from "../src/commands/review-done.js";
import { finishSlice } from "../src/commands/slice-done.js";
import { loadConfig } from "../src/config.js";
import { gate } from "../src/gate.js";
import { blockJob } from "../src/job/blocking.js";
import { listJobs, resolveJob, updateJob } from "../src/job/store.js";
import { fixPrompt, conflictPrompt, nextActions } from "../src/next.js";
import { refreshJob } from "../src/refresh.js";
import { currentAnswer } from "../src/job/answers.js";
import { classifyInput } from "../src/request.js";
import { reviewsDir } from "../src/reviews.js";
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";
import { git } from "./helpers.js";

cleanupAfterEach();

const ctxFor = (cwd: string, stdin = "", out: string[] = []) => ({ cwd, out: (s: string) => out.push(s), err: () => {}, stdin: async () => stdin });
const docs = (t: { project: { jobsDir: string }; job: { id: string } }, f: string) => join(t.project.jobsDir, t.job.id, f);

describe("I1: the job's base branch is used while building", () => {
  it("--base develop (config base main): slice 1 starts from develop and the baseline runs there", async () => {
    const t = await makeProject(undefined, 1);
    git(t.repo, "checkout", "-q", "-b", "develop");
    writeFileSync(join(t.repo, "dev.txt"), "d\n");
    git(t.repo, "add", "dev.txt");
    git(t.repo, "commit", "-q", "-m", "develop only");
    const develop = git(t.repo, "rev-parse", "HEAD");
    git(t.repo, "checkout", "-q", "main");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, base: "develop" }));
    const s = await prepareSlice(t.project, await t.reload(), 1);
    expect(s.parentCommit).toBe(develop);
    expect(existsSync(join(worktreePath(t.project, s), "dev.txt"))).toBe(true);
    expect(JSON.parse(readFileSync(join(t.project.vostDir, "baseline.json"), "utf8")).baseCommit).toBe(develop);
  });
});

async function reviewing(maxRounds = 1) {
  const t = await makeProject(baseConfig({ maxRounds }), 2);
  await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing", round: maxRounds - 1 }));
  const job = await t.reload();
  const dir = reviewsDir(t.project, job, maxRounds);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "reviewer-code.json"), JSON.stringify({ verdict: "changes", findings: [{ slice: 2, severity: "important", file: "a.ts", text: "still broken" }] }));
  return t;
}

describe("I2: a final review blocked at maxRounds can be answered", () => {
  it("the answer grants one more round: the stored findings go to the fix loop and the answer stays in blocked.md", async () => {
    const t = await reviewing(1);
    expect((await finishReview(t.project, await t.reload())).job.state).toBe("blocked");
    expect(await main(["answer", t.job.id], ctxFor(t.repo, "fix it with a guard clause"))).toBe(0);
    expect((await t.reload()).state).toBe("reviewing");
    const r = await finishReview(t.project, await t.reload());
    expect(r.job).toMatchObject({ state: "building", pendingFixes: [2], round: 1 });
    expect(readFileSync(join(reviewsDir(t.project, r.job, 1), "fix-2.md"), "utf8")).toContain("still broken");
    expect(readFileSync(docs(t, "blocked.md"), "utf8")).toMatch(/## Answer[^\n]*\n\nfix it with a guard clause\n$/);
    const heading = await currentAnswer(t.project, r.job);
    expect(heading).toMatch(/^## Answer \S+$/);
    const prompt = fixPrompt({ project: t.project, answers: { [t.job.id]: heading! } }, r.job, r.job.slices[1]!);
    expect(prompt).toContain("blocked.md");
    expect(prompt).toContain(heading!);

    // the next round with findings blocks again
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing", pendingFixes: [] }));
    const job = await t.reload();
    const dir = reviewsDir(t.project, job, 2);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reviewer-code.json"), JSON.stringify({ verdict: "changes", findings: [{ slice: 1, severity: "critical", file: "b.ts", text: "new" }] }));
    expect((await finishReview(t.project, job)).job.state).toBe("blocked");
  });

  it("follow-up 2: an answer from before the current review round is never handed to a fix or conflict agent", async () => {
    const t = await makeProject();
    // an old block, answered while the job was building the first time
    await blockJob(t.project, await t.reload(), "setup failed", "fix it?");
    expect(await main(["answer", t.job.id], ctxFor(t.repo, "use node 22"))).toBe(0);
    // later: a review round with findings sends the job back to building
    await new Promise((r) => setTimeout(r, 5));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing" }));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building", round: 1, pendingFixes: [1] }));
    const job = await t.reload();
    expect(await currentAnswer(t.project, job)).toBeNull();
    const env = { project: t.project };
    expect(fixPrompt(env, job, job.slices[0]!)).not.toContain("blocked.md");
    expect(conflictPrompt(env, job, { slice: 1, worktree: worktreePath(t.project, job.slices[1]!), files: [] })).not.toContain("blocked.md");
    // vost next passes no answer either
    const out: string[] = [];
    expect(await main(["next", "--json"], ctxFor(t.repo, "", out))).toBe(0);
    expect(JSON.stringify(JSON.parse(out.join("")))).not.toContain("blocked.md");
  });

  it("blockJob keeps an earlier answer: the new block is appended", async () => {
    const t = await makeProject();
    await blockJob(t.project, await t.reload(), "first reason", "first question");
    expect(await main(["answer", t.job.id], ctxFor(t.repo, "first answer"))).toBe(0);
    await blockJob(t.project, await t.reload(), "second reason", "second question");
    const md = readFileSync(docs(t, "blocked.md"), "utf8");
    expect(md).toContain("first answer");
    expect(md.trimEnd().endsWith("second question")).toBe(true);
  });
});

describe("I3: building commands need their state and valid approvals", () => {
  it("prepare on a plan_review job is refused and creates no branch or worktree", async () => {
    const t = await makeProject(undefined, 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "plan_review" }));
    await expect(prepareSlice(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3 });
    expect(git(t.repo, "branch", "--list", "feature/s1")).toBe("");
    expect(existsSync(worktreePath(t.project, t.job.slices[0]!))).toBe(false);
  });

  it("gate, slice-done and fix-done refuse outside building", async () => {
    const t = await makeProject(undefined, 1);
    await prepareSlice(t.project, await t.reload(), 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "publishing", pendingFixes: [1] }));
    await expect(gate(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3 });
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3 });
    await expect(finishFix(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3 });
  });

  it("design.md edited mid-build blocks at the next gate; approve re-approves design then plan and the job resumes", async () => {
    const t = await makeProject(undefined, 1);
    await prepareSlice(t.project, await t.reload(), 1);
    writeFileSync(docs(t, "design.md"), "# design, edited\n");
    await expect(gate(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 4 });
    expect(await t.reload()).toMatchObject({ state: "blocked", resumeState: "building", approvalBlocked: true });
    expect(readFileSync(docs(t, "blocked.md"), "utf8")).toContain("design.md/plan.md changed after approval");

    const out: string[] = [];
    expect(await main(["approve"], ctxFor(t.repo, "", out))).toBe(0);
    expect(out.join("")).toContain("Approved the design");
    expect(out.join("")).toContain("needs a new approval too");
    expect(await t.reload()).toMatchObject({ state: "blocked", approvalBlocked: true });
    expect((await t.reload()).approvals.plan).toBeNull();

    const out2: string[] = [];
    expect(await main(["approve", t.job.id], ctxFor(t.repo, "", out2))).toBe(0);
    expect(out2.join("")).toContain("Approved the plan");
    expect(await t.reload()).toMatchObject({ state: "building", approvalBlocked: false });
    expect((await gate(t.project, await t.reload(), 1)).verdict).not.toBe("blocked");
  });

  it("revise recovers a queued job, and refuses a blocked one that already built slices", async () => {
    const t = await makeProject(undefined, 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "queued" }));
    expect(await main(["revise", t.job.id], ctxFor(t.repo, "split the plan"))).toBe(0);
    expect(await t.reload()).toMatchObject({ state: "plan" });
    expect((await t.reload()).approvals.plan).toBeNull();

    const b = await makeProject(undefined, 1);
    await prepareSlice(b.project, await b.reload(), 1);
    writeFileSync(docs(b, "plan.md"), "# plan, edited\n");
    await expect(gate(b.project, await b.reload(), 1)).rejects.toMatchObject({ exitCode: 4 });
    expect(await main(["revise", b.job.id], ctxFor(b.repo, "x"))).toBe(3);
    expect((await b.reload()).state).toBe("blocked");
  });
});

describe("I4: slices merged outside pr_review", () => {
  it("a reviewing job whose PRs are all merged becomes done, and vost next keeps working for the other jobs", async () => {
    const t = await makeProject();
    const f = fakeGh();
    process.env.VOST_GH = FAKE_GH;
    try {
      await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing", slices: j.slices.map((s) => ({ ...s, pr: { number: s.n, url: `u${s.n}` } })) }));
      f.editPrs((prs) => prs.push(...[1, 2].map((n) => ({ number: n, url: `u${n}`, isDraft: true, baseRefName: "main", headRefName: `feature/s${n}`, state: "MERGED", title: "", body: "" }))));
      const out: string[] = [];
      expect(await main(["next", "--json"], ctxFor(t.repo, "", out))).toBe(0);
      expect(JSON.parse(out.join(""))).toEqual([]);
      expect((await t.reload()).state).toBe("done");
    } finally {
      delete process.env.VOST_GH;
    }
  });

  async function mergedBelow() {
    const t = await makeProject();
    fakeGh();
    // slice 1 built and squash-merged into main; slice 2 built on top of it
    await prepareSlice(t.project, await t.reload(), 1);
    const d1 = worktreePath(t.project, (await t.reload()).slices[0]!);
    writeFileSync(join(d1, "one.txt"), "1\n");
    git(d1, "add", "-A");
    git(d1, "commit", "-q", "-m", "one");
    const h1 = git(d1, "rev-parse", "HEAD");
    const d2 = worktreePath(t.project, (await t.reload()).slices[1]!);
    git(t.repo, "worktree", "add", "-q", "-b", "feature/s2", d2, h1);
    writeFileSync(join(d2, "two.txt"), "2\n");
    git(d2, "add", "-A");
    git(d2, "commit", "-q", "-m", "two");
    git(t.repo, "merge", "-q", "--squash", "feature/s1");
    git(t.repo, "commit", "-q", "-m", "squash one");
    await updateJob(t.project, t.job.id, (j) => ({
      ...j,
      slices: j.slices.map((s) => (s.n === 1 ? { ...s, headCommit: h1, state: "passed" as const, pr: { number: 1, url: "u1" } } : { ...s, parentCommit: h1, headCommit: git(d2, "rev-parse", "HEAD"), state: "passed" as const, pr: null })),
    }));
    const f = fakeGh();
    f.editPrs((prs) => prs.push({ number: 1, url: "u1", isDraft: true, baseRefName: "main", headRefName: "feature/s1", state: "MERGED", title: "", body: "" }));
    return { ...t, d2 };
  }

  it("a lower PR merged mid-build rebases the open slices onto the base instead of looping", async () => {
    const t = await mergedBelow();
    const d2 = t.d2;
    const r = await refreshJob(t.project, await t.reload(), { gh: FAKE_GH, rebaseOntoBase: true });
    expect(r.job.state).toBe("building");
    const s2 = r.job.slices[1]!;
    expect(s2.state).toBe("stale");
    expect(s2.parentCommit).toBe(git(t.repo, "rev-parse", "main"));
    expect(git(d2, "log", "--format=%s", "main..HEAD")).toBe("two");
    const { config, sha256, gateSha256 } = await loadConfig(t.project);
    expect(nextActions([r.job], config, [], { project: t.project, configHashes: { gate: gateSha256, legacy: sha256 } })[0]).toMatchObject({ args: ["gate", t.job.id, "2"] });
  });

  it("follow-up 1: a dirty worktree postpones the rebase (warning, no block); a later refresh rebases once it is clean", async () => {
    const t = await mergedBelow();
    writeFileSync(join(t.d2, "wip.txt"), "agent mid-edit\n");
    const first = await refreshJob(t.project, await t.reload(), { gh: FAKE_GH, rebaseOntoBase: true });
    expect(first.job.state).toBe("building");
    expect(first.job.slices[0]!.state).toBe("merged");
    expect(first.warnings.join("\n")).toContain("uncommitted changes");
    expect(git(t.d2, "log", "--format=%s", "main..HEAD")).toBe("two\none");
    // the agent committed; slice 1 is no longer newly merged, but the rebase still happens
    git(t.d2, "add", "-A");
    git(t.d2, "commit", "-q", "-m", "wip");
    const second = await refreshJob(t.project, await t.reload(), { gh: FAKE_GH, rebaseOntoBase: true });
    expect(second.job.state).toBe("building");
    expect(git(t.d2, "log", "--format=%s", "main..HEAD")).toBe("wip\ntwo");
    expect(second.job.slices[1]!.parentCommit).toBe(git(t.repo, "rev-parse", "main"));
    // idempotent: nothing moves on the next refresh
    const head = git(t.d2, "rev-parse", "HEAD");
    await refreshJob(t.project, await t.reload(), { gh: FAKE_GH, rebaseOntoBase: true });
    expect(git(t.d2, "rev-parse", "HEAD")).toBe(head);
  });

  it("follow-up 1: vost next does not rebase a job while one of its actions is running", async () => {
    const t = await mergedBelow();
    process.env.VOST_GH = FAKE_GH;
    try {
      const before = git(t.d2, "rev-parse", "HEAD");
      expect(await main(["next", "--json", "--running", `lead:${t.job.id}:2`], ctxFor(t.repo))).toBe(0);
      expect(git(t.d2, "rev-parse", "HEAD")).toBe(before);
      expect(await main(["next", "--json"], ctxFor(t.repo))).toBe(0);
      expect(git(t.d2, "log", "--format=%s", "main..HEAD")).toBe("two");
    } finally {
      delete process.env.VOST_GH;
    }
  });

  it("follow-up 4: a building or reviewing job whose slices are already all merged (no PR left to watch) becomes done", async () => {
    for (const state of ["building", "reviewing", "publishing"] as const) {
      const t = await makeProject();
      fakeGh();
      await updateJob(t.project, t.job.id, (j) => ({ ...j, state, slices: j.slices.map((s) => ({ ...s, state: "merged" as const })) }));
      expect((await refreshJob(t.project, await t.reload(), { gh: FAKE_GH })).job.state, state).toBe("done");
    }
  });

  it("a corrupt job.json does not break listJobs or next for the other jobs, and status shows it", async () => {
    const t = await makeProject();
    mkdirSync(join(t.project.jobsDir, "099-broken"));
    writeFileSync(join(t.project.jobsDir, "099-broken", "job.json"), "{not json");
    const warned: string[] = [];
    expect((await listJobs(t.project, (w) => warned.push(w))).map((j) => j.id)).toEqual([t.job.id]);
    expect(warned[0]).toContain("099-broken");
    const out: string[] = [];
    expect(await main(["next", "--json"], { ...ctxFor(t.repo, "", out) })).toBe(0);
    expect(JSON.parse(out.join("")).length).toBeGreaterThan(0);
    const status: string[] = [];
    expect(await main(["status"], ctxFor(t.repo, "", status))).toBe(0);
    expect(status.join("")).toContain("099-broken");
    await expect(resolveJob(t.project, "099-broken")).rejects.toThrow(/not valid JSON/);
  });
});

describe("minor fixes", () => {
  it("M1: a blocked gate leaves the slice at the gate, so the gate runs again after the answer", async () => {
    const t = await makeProject(undefined, 1);
    await prepareSlice(t.project, await t.reload(), 1);
    writeFileSync(join(t.repo, ".vost", "config.json"), JSON.stringify(baseConfig({ checks: [{ name: "missing", run: "definitely-not-a-command-xyz", timeoutSec: 30 }] })));
    expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("blocked");
    expect((await t.reload()).slices[0]!.state).toBe("gating");
    expect(await main(["answer", t.job.id], ctxFor(t.repo, "fixed the env"))).toBe(0);
    const { config } = await loadConfig(t.project);
    expect(nextActions([await t.reload()], config, [], { project: t.project })[0]).toMatchObject({ args: ["gate", t.job.id, "1"] });
  });

  it("M2: slice-done removes its failure marker when it blocks", async () => {
    const t = await makeProject(undefined, 1);
    await prepareSlice(t.project, await t.reload(), 1);
    const sliceDir = join(t.project.jobsDir, t.job.id, "slices", "1");
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 3 });
    expect(existsSync(join(sliceDir, "finish-failures"))).toBe(true);
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toMatchObject({ exitCode: 4 });
    expect(existsSync(join(sliceDir, "finish-failures"))).toBe(false);
  });

  it("M4 and M12: the conflict prompt points at the Answer, the fix report path names the feedback cycle", async () => {
    const t = await makeProject();
    const job = { ...(await t.reload()), feedbackCycle: 2, round: 1 };
    const env = { project: t.project };
    expect(fixPrompt(env, job, job.slices[0]!)).toContain("fix-feedback-2-round-1-report.md");
    expect(fixPrompt(env, { ...job, feedbackCycle: 0 }, job.slices[0]!)).toContain("fix-round-1-report.md");
    expect(conflictPrompt({ ...env, answers: { [job.id]: "## Answer 2026-12-30T10:00:00.000Z" } }, job, { slice: 1, worktree: worktreePath(t.project, job.slices[1]!), files: ["a"] })).toContain('section "## Answer 2026-12-30T10:00:00.000Z"');
  });

  it("a Linear URL with a query string or fragment is still a Linear ticket", () => {
    for (const u of ["https://linear.app/acme/issue/ENG-12?foo=1", "https://linear.app/acme/issue/ENG-12#comment-1", "https://linear.app/acme/issue/ENG-12/title-slug?x=y"]) {
      expect(classifyInput(u, "/"), u).toMatchObject({ type: "linear", ticket: "ENG-12" });
    }
  });
});

describe("follow-up 5", () => {
  it("allowing a protected change also clears approvalBlocked", async () => {
    const t = await makeProject(undefined, 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "blocked", resumeState: "building", approvalBlocked: true }));
    writeFileSync(join(t.project.jobsDir, t.job.id, "pending-protected.json"), JSON.stringify({ slice: 1, commit: "c", changes: [{ path: "a", blobSha: "b" }] }));
    expect(await main(["approve", t.job.id], ctxFor(t.repo))).toBe(0);
    expect(await t.reload()).toMatchObject({ state: "building", approvalBlocked: false });
  });
});

describe("incremental repeat reviews", () => {
  const pass = JSON.stringify({ verdict: "pass", findings: [] });
  const important = JSON.stringify({ verdict: "changes", findings: [{ slice: 1, severity: "important", file: "a.ts", text: "broken" }] });
  const minorOnly = JSON.stringify({ verdict: "pass", findings: [{ slice: 1, severity: "minor", file: "a.ts", text: "nit" }] });

  async function commitAndGate(t: Awaited<ReturnType<typeof makeProject>>, files: Record<string, string>) {
    const dir = worktreePath(t.project, (await t.reload()).slices[0]!);
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "work");
    expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("pass");
  }

  /** Round 1 done with the given results for code, security and ui; then a fix commit and round 2 started. */
  async function roundTwo(setting: boolean, results: Record<string, string>, fix: Record<string, string>) {
    const t = await makeProject(baseConfig({ incrementalReview: setting }), 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => ({ ...s, surfaces: ["security", "ui"] as ("security" | "ui")[] })) }));
    await prepareSlice(t.project, await t.reload(), 1);
    await commitAndGate(t, { "src/a.txt": "one\n" });
    const first = await startReview(t.project, await t.reload());
    expect(first.reviewers!.map((r) => r.carried)).toEqual([false, false, false]);
    const dir = reviewsDir(t.project, first, 1);
    mkdirSync(dir, { recursive: true });
    for (const [n, body] of Object.entries(results)) writeFileSync(join(dir, `${n}.json`), body);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building", round: 1, pendingFixes: [] }));
    await commitAndGate(t, fix);
    return { t, first, dir };
  }

  const all = { "reviewer-code": pass, "reviewer-security": pass, "reviewer-ui": pass };
  const byName = (j: Awaited<ReturnType<typeof startReview>>, n: string) => j.reviewers!.find((r) => r.name === n)!;

  it("a fix adding res.redirect( reruns reviewer-security; the untouched passing reviewer-ui is carried", async () => {
    const { t, dir } = await roundTwo(true, all, { "src/a.txt": "two\n", "src/r.ts": "res.redirect(x)\n" });
    const job = await startReview(t.project, await t.reload());
    expect(byName(job, "reviewer-security")).toMatchObject({ carried: false, incremental: { previousResult: join(dir, "reviewer-security.json") } });
    expect(byName(job, "reviewer-security").reasons.join("\n")).toContain("redirect");
    expect(byName(job, "reviewer-code").carried).toBe(false);
    expect(byName(job, "reviewer-ui")).toMatchObject({ carried: true, incremental: null });
    const next = reviewsDir(t.project, job, 2);
    expect(readFileSync(join(next, "reviewer-ui.json"), "utf8")).toBe(pass);
    expect(existsSync(join(next, "reviewer-security.json"))).toBe(false);
    expect(job.reviewedHeads).toEqual({ "1": job.slices[0]!.headCommit });

    const env = { project: t.project, sliceTasks: {}, reviewsDone: { [job.id]: ["reviewer-ui"] }, briefsMissing: {}, conflicts: {}, answers: {}, configHashes: { gate: "", legacy: "" } };
    const { config } = await loadConfig(t.project);
    const actions = nextActions([job], config, [], env as never);
    expect(actions.map((a) => a.key)).toEqual([`review:${job.id}:2:reviewer-code`, `review:${job.id}:2:reviewer-security`]);
    const prompt = actions[1]!.kind === "agent" ? actions[1]!.prompt : "";
    expect(prompt).toContain(`Previous result: ${join(dir, "reviewer-security.json")}`);
    expect(prompt).toMatch(/Fix diff slice 1: [0-9a-f]{40}\.\.[0-9a-f]{40}/);
    // with every result present, only review-done is left
    const done = nextActions([job], config, [], { ...env, reviewsDone: { [job.id]: ["reviewer-ui"] } } as never);
    expect(done.length).toBe(2);
  });

  it("a reviewer with an important finding reruns", async () => {
    const { t } = await roundTwo(true, { ...all, "reviewer-ui": important }, { "src/a.txt": "two\n" });
    const job = await startReview(t.project, await t.reload());
    expect(byName(job, "reviewer-ui")).toMatchObject({ carried: false });
    expect(byName(job, "reviewer-ui").incremental).not.toBeNull();
    expect(byName(job, "reviewer-security").carried).toBe(true);
  });

  it("minor findings of a carried result are not logged again", async () => {
    const { t } = await roundTwo(true, { ...all, "reviewer-ui": minorOnly }, { "src/a.txt": "two\n" });
    const job = await startReview(t.project, await t.reload());
    expect(byName(job, "reviewer-ui").carried).toBe(true);
    const next = reviewsDir(t.project, job, 2);
    writeFileSync(join(next, "reviewer-code.json"), pass);
    const { collectReviews } = await import("../src/reviews.js");
    expect(await collectReviews(t.project, job)).toEqual({ status: "pass", minor: [] });
  });

  it("a reviewer first selected in round 2 gets the full prompt", async () => {
    const t = await makeProject(baseConfig({ incrementalReview: true }), 1);
    await prepareSlice(t.project, await t.reload(), 1);
    await commitAndGate(t, { "src/a.txt": "one\n" });
    const first = await startReview(t.project, await t.reload());
    expect(first.reviewers!.map((r) => r.name)).toEqual(["reviewer-code"]);
    mkdirSync(reviewsDir(t.project, first, 1), { recursive: true });
    writeFileSync(join(reviewsDir(t.project, first, 1), "reviewer-code.json"), pass);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building", round: 1, pendingFixes: [] }));
    await commitAndGate(t, { "src/r.ts": "res.redirect(x)\n" });
    const job = await startReview(t.project, await t.reload());
    expect(byName(job, "reviewer-security")).toMatchObject({ carried: false, incremental: null });
    expect(byName(job, "reviewer-code").incremental).not.toBeNull();
  });

  it("round 1 after feedback is full", async () => {
    const { t } = await roundTwo(true, all, { "src/a.txt": "two\n" });
    await updateJob(t.project, t.job.id, (j) => ({ ...j, feedbackCycle: 1, round: 0 }));
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.every((r) => !r.carried && r.incremental === null)).toBe(true);
  });

  it("setting off: every reviewer reruns with the full prompt", async () => {
    const { t } = await roundTwo(false, all, { "src/a.txt": "two\n" });
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.every((r) => !r.carried && r.incremental === null)).toBe(true);
    expect(job.reviewedHeads).not.toBeNull();
  });
});
