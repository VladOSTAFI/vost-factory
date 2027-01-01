import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { JobSchema, SliceSchema, type Job } from "../src/job/schema.js";
import { conflictPrompt, feedbackPrompt, fixPrompt, nextActions, type NextEnv } from "../src/next.js";
import { reviewerPrompt } from "../src/prompts/reviewer.js";
import { baseConfig } from "./factory.js";

const env: NextEnv = {
  project: { root: "/w/app", vostDir: "/w/app/.vost", jobsDir: "/w/app/.vost/jobs", name: "app" },
};
const cfg = (over: Record<string, unknown> = {}) => parseConfig(baseConfig(over));

const slice = (n: number, over: Record<string, unknown> = {}) =>
  SliceSchema.parse({ n, title: `s${n}`, branch: `feature/s${n}`, worktree: `../.worktrees-app/feature/s${n}`, ...over });

function job(seq: number, state: Job["state"], slices: Job["slices"] = [slice(1), slice(2)], over: Partial<Job> = {}): Job {
  return JobSchema.parse({
    schemaVersion: 1,
    id: `${String(seq).padStart(3, "0")}-job`,
    title: "t",
    source: { type: "text", ref: "inline", sha256: "a".repeat(64) },
    base: "main",
    state,
    slices,
    createdAt: `2026-12-30T10:0${seq}:00Z`,
    updatedAt: "2026-12-30T10:00:00Z",
    ...over,
  });
}

describe("nextActions", () => {
  it("with concurrency 2 and three queued jobs, the two oldest start", () => {
    const a = nextActions([job(3, "queued"), job(1, "queued"), job(2, "queued")], cfg({ concurrency: 2 }), [], env);
    expect(a.filter((x) => x.kind === "cli").map((x) => x.key)).toEqual(["start:001-job", "start:002-job"]);
    expect(a.find((x) => x.jobId === "003-job")).toMatchObject({ kind: "waiting" });
  });

  it("a building job holds a slot, and a started job is not started twice", () => {
    const jobs = [job(1, "building"), job(2, "queued"), job(3, "queued")];
    const a = nextActions(jobs, cfg({ concurrency: 2 }), ["start:002-job"], env);
    expect(a.filter((x) => x.kind !== "waiting").map((x) => x.jobId)).toEqual(["001-job"]);
    expect(a.find((x) => x.jobId === "003-job")).toMatchObject({ kind: "waiting" });
  });

  it("a blocked job frees its slot", () => {
    const jobs = [job(1, "blocked", [slice(1)], { resumeState: "building" }), job(2, "queued")];
    const a = nextActions(jobs, cfg({ concurrency: 1 }), [], env);
    expect(a).toEqual([{ key: "start:002-job", jobId: "002-job", kind: "cli", args: ["start", "002-job"] }]);
  });

  it("a job in building with nothing running gets its interrupted step again", () => {
    const building = slice(1, { state: "building", parentCommit: "p".repeat(40), headCommit: "p".repeat(40) });
    const j = job(1, "building", [building, slice(2)]);
    const a = nextActions([j], cfg(), [], env);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ key: "lead:001-job:1", kind: "agent", agent: "vost:slice-lead", after: ["slice-done", "001-job", "1"] });
    expect(nextActions([j], cfg(), ["lead:001-job:1"], env)).toEqual([]);
    const gating = job(1, "building", [{ ...building, state: "gating" }, slice(2)]);
    expect(nextActions([gating], cfg(), [], env)[0]).toMatchObject({ kind: "cli", args: ["gate", "001-job", "1"] });
  });

  it("a prepared building slice with a missing brief gets prepare, not the slice-lead", () => {
    const building = slice(1, { state: "building", parentCommit: "p".repeat(40), headCommit: "p".repeat(40) });
    const j = job(1, "building", [building, slice(2)]);
    const a = nextActions([j], cfg(), [], { ...env, briefsMissing: { "001-job": true } });
    expect(a).toEqual([{ key: "prepare:001-job:1", jobId: "001-job", kind: "cli", args: ["prepare", "001-job", "1"] }]);
    expect(nextActions([j], cfg(), [], { ...env, briefsMissing: { "001-job": false } })[0]).toMatchObject({ key: "lead:001-job:1" });
  });

  it("a passed slice is followed by prepare for the next one", () => {
    const passed = slice(1, { state: "passed", parentCommit: "p", headCommit: "h", gate: { verdict: "pass", commit: "h", parent: "p", configSha256: "c" } });
    const a = nextActions([job(1, "building", [passed, slice(2)])], cfg(), [], env);
    expect(a).toEqual([{ key: "prepare:001-job:2", jobId: "001-job", kind: "cli", args: ["prepare", "001-job", "2"] }]);
  });

  it("no action is returned for jobs waiting for approval", () => {
    const states = ["design", "design_review", "plan", "plan_review", "pr_review", "done", "cancelled"] as const;
    expect(nextActions(states.map((s, i) => job(i + 1, s)), cfg(), [], env)).toEqual([]);
  });

  it("a publishing job gets the publish action, and not twice", () => {
    const j = job(1, "publishing", [slice(1)]);
    expect(nextActions([j], cfg(), [], env)).toEqual([{ key: "publish:001-job", jobId: "001-job", kind: "cli", args: ["publish", "001-job"] }]);
    expect(nextActions([j], cfg(), ["publish:001-job"], env)).toEqual([]);
  });

  it("the slice-lead prompt starts with the four fixed lines and points to the gate log after a FAIL", () => {
    const failed = slice(1, {
      state: "building",
      parentCommit: "p".repeat(40),
      headCommit: "h".repeat(40),
      attempt: 2,
      gate: { verdict: "fail", commit: "h".repeat(40), parent: "p".repeat(40), configSha256: "c" },
    });
    const a = nextActions([job(1, "building", [failed])], cfg({ maxRounds: 3 }), [], env)[0]!;
    if (a.kind !== "agent") throw new Error("expected an agent action");
    const lines = a.prompt.split("\n");
    expect(lines.slice(0, 4).map((l) => l.split(":")[0])).toEqual(["Job folder", "Worktree", "Branch", "Slice"]);
    expect(lines[1]).toBe("Worktree: /w/.worktrees-app/feature/s1");
    expect(a.prompt).toContain("/w/app/.vost/jobs/001-job/slices/1/gate-2.log");
    expect(lines[4]).toBe("Stage: slice-lead");
    expect(lines[5]).toBe("Attempt: 3");
  });

  it("a slice that used all its rounds is not started again: slice-done blocks the job", () => {
    const failed = slice(1, {
      state: "building",
      parentCommit: "p".repeat(40),
      headCommit: "h".repeat(40),
      attempt: 3,
      gate: { verdict: "fail", commit: "h".repeat(40), parent: "p".repeat(40), configSha256: "c" },
    });
    const a = nextActions([job(1, "building", [failed])], cfg({ maxRounds: 3 }), [], env);
    expect(a.map((x) => x.kind)).toEqual(["cli"]);
    expect(a[0]).toMatchObject({ args: ["slice-done", "001-job", "1"] });
  });

  it("a passed slice without a gate result goes through the gate again (it does not wait forever)", () => {
    const passed = [slice(1, { state: "passed" }), slice(2, { state: "passed" })];
    expect(nextActions([job(1, "building", passed)], cfg(), [], env)[0]).toMatchObject({ kind: "cli", args: ["gate", "001-job", "1"] });
  });

  it("C2: a gate PASS recorded under another config is not valid: the slice is gated again instead of review-start being refused forever", () => {
    const g = (c: string, commit = "h", parent = "p") => ({ verdict: "pass" as const, commit, parent, configSha256: c });
    const s1 = slice(1, { state: "passed", parentCommit: "p", headCommit: "h", gate: g("new") });
    const s2 = slice(2, { state: "passed", parentCommit: "h", headCommit: "h2", gate: g("old", "h2", "h") });
    const withSha = { ...env, configHashes: { gate: "new", legacy: "whole" } };
    expect(nextActions([job(1, "building", [s1, s2])], cfg(), [], withSha)[0]).toMatchObject({ kind: "cli", args: ["gate", "001-job", "2"] });
    const both = [s1, { ...s2, gate: g("new", "h2", "h") }];
    expect(nextActions([job(1, "building", both)], cfg(), [], withSha)[0]).toMatchObject({ kind: "cli", args: ["review-start", "001-job"] });
  });

  it("I4: a reviewing job whose slices are all merged gets no reviewer and breaks no other job", () => {
    const merged = [slice(1, { state: "merged" }), slice(2, { state: "merged" })];
    const a = nextActions([job(1, "reviewing", merged), job(2, "queued")], cfg(), [], env);
    expect(a.find((x) => x.jobId === "001-job")).toMatchObject({ kind: "waiting" });
    expect(a.find((x) => x.jobId === "002-job")).toMatchObject({ kind: "cli", args: ["start", "002-job"] });
  });

  it("I4: an error while working out one job's step becomes a waiting action; the other jobs still get theirs", () => {
    const broken = job(1, "building", [slice(1, { state: "building", parentCommit: "p" })]);
    // a slice whose worktree path cannot be built makes the prompt builder throw
    (broken.slices[0] as { worktree: unknown }).worktree = null;
    const a = nextActions([broken, job(2, "queued")], cfg(), [], env);
    expect(a.find((x) => x.jobId === "001-job")).toMatchObject({ kind: "waiting" });
    expect(a.find((x) => x.jobId === "002-job")).toMatchObject({ kind: "cli" });
  });
});

describe("fix loop", () => {
  const sha = (c: string) => c.repeat(40);
  const gate = (commit: string, parent: string) => ({ verdict: "pass" as const, commit, parent, configSha256: "c" });
  const stacked = (over: Record<number, Record<string, unknown>> = {}) =>
    [1, 2, 3].map((n) => {
      const parent = n === 1 ? sha("0") : sha(String(n - 1));
      const head = sha(String(n));
      return slice(n, { state: "passed", parentCommit: parent, headCommit: head, gate: gate(head, parent), ...over[n] });
    });
  const building = (slices: Job["slices"], over: Partial<Job> = {}) => job(1, "building", slices, { round: 1, pendingFixes: [1, 3], ...over });
  const step = (j: Job) => nextActions([j], cfg({ maxRounds: 3 }), [], env)[0]!;

  it("findings in slices 1 and 3 are fixed in that order with a restack after each", () => {
    let slices = stacked();
    let a = step(building(slices));
    expect(a).toMatchObject({ key: "fix:001-job:1", kind: "agent", agent: "vost:implementer", after: ["fix-done", "001-job", "1"] });
    if (a.kind !== "agent") throw new Error();
    expect(a.prompt.split("\n").slice(0, 4).map((l) => l.split(":")[0])).toEqual(["Job folder", "Worktree", "Branch", "Slice"]);
    expect(a.prompt).toContain("/w/app/.vost/jobs/001-job/reviews/round-1/fix-1.md");

    // fix-done 1: slice 1 has a new head and is stale; slice 2 still builds on the old one
    slices = stacked({ 1: { state: "stale", headCommit: sha("a"), gate: gate(sha("1"), sha("0")) } });
    a = step(building(slices, { pendingFixes: [3] }));
    expect(a).toMatchObject({ kind: "cli", args: ["restack", "001-job", "1"] });

    // restack 1: everything from slice 1 up is stale and consistent again; slice 3 is fixed before any gate
    slices = [
      slice(1, { state: "stale", parentCommit: sha("0"), headCommit: sha("a") }),
      slice(2, { state: "stale", parentCommit: sha("a"), headCommit: sha("b") }),
      slice(3, { state: "stale", parentCommit: sha("b"), headCommit: sha("c") }),
    ];
    a = step(building(slices, { pendingFixes: [3] }));
    expect(a).toMatchObject({ key: "fix:001-job:3", kind: "agent" });

    // fix-done 3: no fixes left, no restack above the top slice, the gates run bottom-up
    slices = [slices[0]!, slices[1]!, { ...slices[2]!, headCommit: sha("d") }];
    expect(step(building(slices, { pendingFixes: [] }))).toMatchObject({ kind: "cli", args: ["gate", "001-job", "1"] });
  });

  it("no review starts while any slice is stale", () => {
    const stale = stacked({ 2: { state: "stale" } });
    expect(step(building(stale, { pendingFixes: [] }))).toMatchObject({ kind: "cli", args: ["gate", "001-job", "2"] });
    expect(step(building(stacked(), { pendingFixes: [] }))).toMatchObject({ kind: "cli", args: ["review-start", "001-job"] });
  });

  it("a stopped restack is handed to an agent that continues it", () => {
    const j = building(stacked(), { pendingFixes: [] });
    const marker = { slice: 1, worktree: "/w/.worktrees-app/feature/s2", files: ["a.txt"] };
    const a = nextActions([j], cfg(), [], { ...env, conflicts: { [j.id]: marker } })[0]!;
    expect(a).toMatchObject({ key: "resolve:001-job:1", kind: "agent", after: ["restack", "001-job", "1", "--continue"] });
    if (a.kind === "agent") expect(a.prompt.split("\n")[1]).toBe("Worktree: /w/.worktrees-app/feature/s2");
  });

  it("a reviewing job starts each missing reviewer with its model, then evaluates", () => {
    const j = job(1, "reviewing", stacked({ 1: { surfaces: ["ui"] } }));
    const a = nextActions([j], cfg(), [], { ...env, reviewsDone: { [j.id]: ["reviewer-code"] } });
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ key: "review:001-job:1:reviewer-ui", agent: "vost:reviewer-ui", model: "sonnet", after: ["review-done", "001-job", "--reviewer", "reviewer-ui"] });
    if (a[0]!.kind === "agent") expect(a[0]!.prompt).toContain("/w/app/.vost/jobs/001-job/reviews/round-1/reviewer-ui.json");
    expect(nextActions([j], cfg(), [], { ...env, reviewsDone: { [j.id]: ["reviewer-code", "reviewer-ui"] } })[0]).toMatchObject({ kind: "cli", args: ["review-done", "001-job"] });
  });
});

describe("prompts", () => {
  const sha = (c: string) => c.repeat(40);
  const gate = (commit: string, parent: string) => ({ verdict: "pass" as const, commit, parent, configSha256: "c" });
  const two = () => [
    slice(1, { state: "passed", parentCommit: sha("0"), headCommit: sha("1"), gate: gate(sha("1"), sha("0")), surfaces: ["security", "ui"] }),
    slice(2, { state: "passed", parentCommit: sha("1"), headCommit: sha("2"), gate: gate(sha("2"), sha("1")) }),
  ];
  const lead = (over: Record<string, unknown> = {}) => slice(1, { state: "building", parentCommit: sha("p"), headCommit: sha("p"), ...over });
  const withTasks = { ...env, sliceTasks: { "001-job": [3, 4] } };
  const agentOf = (a: ReturnType<typeof nextActions>[number] | undefined) => {
    if (a?.kind !== "agent") throw new Error(`expected an agent action, got ${JSON.stringify(a)}`);
    return a;
  };
  const stageOf = (prompt: string) => prompt.split("\n").slice(4, 6);

  it("the slice-lead prompt lists the briefs, the task review mode and the round limit, and no plan, design or plugin path", () => {
    const a = agentOf(nextActions([job(1, "building", [lead(), slice(2)])], cfg({ maxRounds: 4 }), [], withTasks)[0]);
    const lines = a.prompt.split("\n");
    expect(lines.slice(0, 6).map((l) => l.split(":")[0])).toEqual(["Job folder", "Worktree", "Branch", "Slice", "Stage", "Attempt"]);
    expect(stageOf(a.prompt)).toEqual(["Stage: slice-lead", "Attempt: 1"]);
    const dir = "/w/app/.vost/jobs/001-job";
    expect(lines).toContain(`Ledger: ${dir}/ledger.md`);
    expect(lines.some((l) => l.startsWith(`Slice folder: ${dir}/slices/1`))).toBe(true);
    const i = lines.indexOf("Briefs:");
    expect(lines.slice(i + 1, i + 3)).toEqual([`- ${dir}/slices/1/task-3-brief.md`, `- ${dir}/slices/1/task-4-brief.md`]);
    expect(lines).toContain("Task review: always");
    expect(lines).toContain(`Result file: ${dir}/slices/1/result.json`);
    expect(lines).toContain("Maximum fix rounds per task review: 4");
    expect(a.prompt).toContain("never in the worktree");
    for (const bad of ["plan.md", "design.md", "skills/", "pluginRoot", "Skill folder", "VOST_SDD_WORKSPACE"]) expect(a.prompt, bad).not.toContain(bad);
  });

  it("the slice-lead prompt carries the job's frozen task review mode", () => {
    const j = job(1, "building", [lead(), slice(2)]);
    expect(agentOf(nextActions([j], cfg({ taskReview: "never" }), [], withTasks)[0]).prompt.split("\n")).toContain("Task review: never");
  });

  it("fix and conflict prompts have Stage fixes and the fix round as attempt, and no plan", () => {
    const j = job(1, "building", two(), { round: 2, pendingFixes: [1] });
    const fix = fixPrompt(env, j, j.slices[0]!);
    expect(stageOf(fix)).toEqual(["Stage: fixes", "Attempt: 2"]);
    expect(fix).not.toContain("plan.md");
    expect(fix).toContain("design.md");
    const marker = { slice: 1, worktree: "/w/.worktrees-app/feature/s2", files: ["a.txt"] };
    expect(stageOf(conflictPrompt(env, j, marker))).toEqual(["Stage: fixes", "Attempt: 2"]);
    // round 0 (the user's feedback) counts as attempt 1
    const feedbackFix = { ...j, round: 0, feedbackCycle: 1 };
    expect(stageOf(fixPrompt(env, feedbackFix, j.slices[0]!))).toEqual(["Stage: fixes", "Attempt: 1"]);
    expect(stageOf(conflictPrompt(env, feedbackFix, marker))).toEqual(["Stage: fixes", "Attempt: 1"]);
    expect(conflictPrompt(env, j, marker)).not.toContain("plan.md");
  });

  it("feedback and reviewer prompts have their stage and attempt", () => {
    const j = job(1, "reviewing", two(), { round: 1 });
    expect(stageOf(feedbackPrompt(env, { ...j, feedbackCycle: 1 }))).toEqual(["Stage: feedback", "Attempt: 1"]);
    expect(stageOf(reviewerPrompt(env, j, "reviewer-security"))).toEqual(["Stage: final-review", "Attempt: 2"]);
  });

  it("no generated prompt names the plugin folder or a skill", () => {
    const building = job(1, "building", two(), { round: 1, pendingFixes: [1] });
    const prompts = [
      agentOf(nextActions([job(1, "building", [lead(), slice(2)])], cfg(), [], withTasks)[0]).prompt,
      fixPrompt(env, building, building.slices[0]!),
      conflictPrompt(env, building, { slice: 1, worktree: "/w/.worktrees-app/feature/s2", files: [] }),
      feedbackPrompt(env, { ...building, feedbackCycle: 1 }),
      reviewerPrompt(env, job(1, "reviewing", two()), "reviewer-code"),
    ];
    for (const p of prompts) {
      for (const bad of ["skills/", "pluginRoot", "CLAUDE_PLUGIN_ROOT", "vost:"]) expect(p, bad).not.toContain(bad);
    }
  });
});

describe("models", () => {
  const sha = (c: string) => c.repeat(40);
  const gate = (commit: string, parent: string) => ({ verdict: "pass" as const, commit, parent, configSha256: "c" });
  const two = () => [
    slice(1, { state: "passed", parentCommit: sha("0"), headCommit: sha("1"), gate: gate(sha("1"), sha("0")), surfaces: ["security", "ui"] }),
    slice(2, { state: "passed", parentCommit: sha("1"), headCommit: sha("2"), gate: gate(sha("2"), sha("1")) }),
  ];
  const lead = slice(1, { state: "building", parentCommit: sha("p"), headCommit: sha("p") });
  const marker = { slice: 1, worktree: "/w/.worktrees-app/feature/s2", files: ["a.txt"] };
  /** One agent action of every kind: slice-lead, fix, conflict, feedback and the three reviewers. */
  const agentActions = (over: Record<string, unknown>) => {
    const c = cfg(over);
    const building = job(1, "building", two(), { round: 1, pendingFixes: [1] });
    return [
      ...nextActions([job(1, "building", [lead, slice(2)])], c, [], env),
      ...nextActions([building], c, [], env),
      ...nextActions([building], c, [], { ...env, conflicts: { [building.id]: marker } }),
      ...nextActions([{ ...building, pendingFeedback: true, feedbackCycle: 1, round: 0 }], c, [], env),
      ...nextActions([job(1, "reviewing", two())], c, [], env),
    ];
  };

  it("models as a string puts that model on every agent action", () => {
    const a = agentActions({ models: "haiku" });
    expect(a.map((x) => x.key)).toEqual(["lead:001-job:1", "fix:001-job:1", "resolve:001-job:1", "feedback:001-job:1", "review:001-job:1:reviewer-code", "review:001-job:1:reviewer-security", "review:001-job:1:reviewer-ui"]);
    for (const x of a) expect(x, x.key).toMatchObject({ kind: "agent", model: "haiku" });
  });

  it("each role gets its own model; default leaves the model out", () => {
    const a = agentActions({ models: { sliceLead: "opus", fixer: "default", reviewerCode: "fable", reviewerSecurity: "haiku", reviewerUi: "default" } });
    const byKey = Object.fromEntries(a.map((x) => [x.key, x]));
    expect(byKey["lead:001-job:1"]).toMatchObject({ model: "opus" });
    expect("model" in byKey["fix:001-job:1"]!).toBe(false);
    expect("model" in byKey["resolve:001-job:1"]!).toBe(false);
    expect(byKey["feedback:001-job:1"]).toMatchObject({ model: "fable" });
    expect(byKey["review:001-job:1:reviewer-code"]).toMatchObject({ model: "fable" });
    expect(byKey["review:001-job:1:reviewer-security"]).toMatchObject({ model: "haiku" });
    expect("model" in byKey["review:001-job:1:reviewer-ui"]!).toBe(false);
  });

  it("with no models key the slice-lead and fixer run on sonnet and reviewers on their reviewers value", () => {
    const byKey = Object.fromEntries(agentActions({}).map((x) => [x.key, x]));
    expect(byKey["lead:001-job:1"]).toMatchObject({ model: "sonnet" });
    expect(byKey["fix:001-job:1"]).toMatchObject({ model: "sonnet" });
    expect(byKey["review:001-job:1:reviewer-ui"]).toMatchObject({ model: "sonnet" });
  });

  it("a job's frozen settings win over the config", () => {
    const c = cfg({ models: "haiku" });
    const frozen = { taskReview: "always" as const, fastPathMaxLines: 300, incrementalReview: false, models: { sliceLead: "opus", implementer: "sonnet", taskReviewer: "opus", fixer: "sonnet", reviewerCode: "opus", reviewerSecurity: "opus", reviewerUi: "sonnet" } };
    const a = nextActions([job(1, "building", [lead, slice(2)], { settings: frozen })], c, [], env)[0]!;
    expect(a).toMatchObject({ model: "opus" });
  });
});

describe("the fast path", () => {
  const P = "p".repeat(40);
  const building = (over: Record<string, unknown> = {}) => slice(1, { state: "building", parentCommit: P, headCommit: P, ...over });

  it("a fast building job whose tasks are unknown (plan.md unreadable) waits instead of naming a brief", () => {
    const j = job(1, "building", [building()], { fast: true });
    for (const e of [env, { ...env, sliceTasks: {} }, { ...env, sliceTasks: { "001-job": [] } }]) {
      const a = nextActions([j], cfg(), [], e);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ key: "wait:001-job", kind: "waiting" });
      expect((a[0] as { reason: string }).reason).toContain("plan.md cannot be read");
      expect(a.some((x) => x.kind === "agent")).toBe(false);
    }
  });

  it("with the tasks known, the fast implementer names the brief of the first task", () => {
    const j = job(1, "building", [building()], { fast: true });
    const a = nextActions([j], cfg(), [], { ...env, sliceTasks: { "001-job": [7] } });
    expect((a[0] as { prompt: string }).prompt).toContain("task-7-brief.md");
  });

  it("a fast building job gets an implementer action and never a slice-lead", () => {
    const j = job(1, "building", [building()], { fast: true });
    const a = nextActions([j], cfg(), [], { ...env, sliceTasks: { "001-job": [4] } });
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ key: "impl:001-job:1", kind: "agent", agent: "vost:implementer", model: "sonnet", after: ["slice-done", "001-job", "1"] });
    const prompt = (a[0] as { prompt: string }).prompt;
    const lines = prompt.split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "Job folder: /w/app/.vost/jobs/001-job",
      expect.stringMatching(/^Worktree: /),
      "Branch: feature/s1",
      "Slice: 1 of 1: s1",
      "Stage: implementation",
      "Attempt: 1",
    ]);
    expect(prompt).toContain("Brief: /w/app/.vost/jobs/001-job/slices/1/task-4-brief.md");
    expect(prompt).toContain("Result file: /w/app/.vost/jobs/001-job/slices/1/result.json");
    expect(prompt).toContain('{"status":"ready","tasks":[4]}');
    expect(prompt).toContain("finish-feedback.md");
    expect(a.some((x) => x.key.startsWith("lead:"))).toBe(false);
  });

  it("a retry after a failed gate names the gate log and is attempt 2", () => {
    const gate = { verdict: "fail", commit: "h".repeat(40), parent: P, configSha256: "c" };
    const j = job(1, "building", [building({ attempt: 1, gateLog: 1, gate })], { fast: true });
    const prompt = (nextActions([j], cfg(), [], { ...env, sliceTasks: { "001-job": [1] } })[0] as { prompt: string }).prompt;
    expect(prompt).toContain("Attempt: 2");
    expect(prompt).toContain("/w/app/.vost/jobs/001-job/slices/1/gate-1.log");
  });
});
