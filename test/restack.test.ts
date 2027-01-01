import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { updateJob } from "../src/job/store.js";
import { finishFix } from "../src/commands/fix-done.js";
import { main } from "../src/cli.js";
import { startReview } from "../src/commands/review-start.js";
import { gate } from "../src/gate.js";
import { baseConfig, writeFixReport } from "./factory.js";
import { needsRestack, restack } from "../src/restack.js";
import { initStack } from "../src/stack.js";
import { worktreePath } from "../src/worktrees.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";

cleanupAfterEach();

type Edit = Record<string, string>;

/**
 * A building job with a real three-slice stack: slice k's worktree starts from slice k-1's head and writes `edits[k]`.
 * Mode "git": never published (no PR, no gh stack), as during the first build. Mode "gh": published, so the
 * branches form a gh stack and every slice has a PR.
 */
async function stackOf(edits: Edit[] = [{ "a.txt": "a\n" }, { "b.txt": "b\n" }, { "c.txt": "c\n" }], mode: "git" | "gh" = "git") {
  const t = await makeProject(undefined, 3);
  fakeGh();
  let parent = git(t.repo, "rev-parse", "main");
  const dirs: string[] = [];
  for (const [i, files] of edits.entries()) {
    const slice = t.job.slices[i]!;
    const dir = worktreePath(t.project, slice);
    git(t.repo, "worktree", "add", "-q", "-b", slice.branch, dir, parent);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `slice ${i + 1}`);
    const head = git(dir, "rev-parse", "HEAD");
    const p = parent;
    await updateJob(t.project, t.job.id, (j) => ({
      ...j,
      state: "building",
      slices: j.slices.map((s) => (s.n === i + 1 ? { ...s, parentCommit: p, headCommit: head, state: "passed" as const } : s)),
    }));
    parent = head;
    dirs.push(dir);
  }
  if (mode === "gh") {
    await initStack(t.project, await t.reload(), { gh: FAKE_GH });
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => ({ ...s, pr: { number: s.n, url: `u${s.n}` } })) }));
  }
  const fix = (n: number, files: Edit, msg = "fix") => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dirs[n - 1]!, f), text);
    git(dirs[n - 1]!, "add", "-A");
    git(dirs[n - 1]!, "commit", "-q", "-m", msg);
  };
  const tips = () => dirs.map((d) => git(d, "rev-parse", "HEAD"));
  return { ...t, dirs, fix, tips };
}

const opts = { gh: FAKE_GH };
const stack = (edits?: Edit[]) => stackOf(edits, "git");

describe.each(["git", "gh"] as const)("restack (%s)", (mode) => {
  const stack = (edits?: Edit[]) => stackOf(edits, mode);

  it("needsRestack names the lowest slice whose head differs from the next parent", async () => {
    const t = await stack();
    expect(needsRestack(await t.reload())).toBeNull();
    t.fix(1, { "fix.txt": "f\n" });
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 1 ? { ...s, headCommit: git(t.dirs[0]!, "rev-parse", "HEAD") } : s)) }));
    expect(needsRestack(await t.reload())).toBe(1);
  });

  it("after changing slice 1 of 3, slices 2 and 3 contain the change", async () => {
    const t = await stack();
    t.fix(1, { "fix.txt": "f\n" });
    expect(await restack(t.project, await t.reload(), 1, undefined, opts)).toEqual({ status: "done" });
    for (const d of t.dirs) expect(readFileSync(join(d, "fix.txt"), "utf8")).toBe("f\n");
    expect(existsSync(join(t.dirs[2]!, "b.txt"))).toBe(true);
    const job = await t.reload();
    expect(job.slices.map((s) => s.state)).toEqual(["stale", "stale", "stale"]);
    expect(job.slices.map((s) => s.headCommit)).toEqual(t.tips());
    expect(job.slices[1]!.parentCommit).toBe(t.tips()[0]);
    expect(job.slices[2]!.parentCommit).toBe(t.tips()[1]);
    expect(needsRestack(job)).toBeNull();
  });

  it("a dirty upper worktree refuses the restack before anything moves", async () => {
    const t = await stack();
    t.fix(1, { "fix.txt": "f\n" });
    writeFileSync(join(t.dirs[2]!, "c.txt"), "dirty\n");
    const before = t.tips();
    const f = fakeGh();
    await expect(restack(t.project, await t.reload(), 1, undefined, opts)).rejects.toMatchObject({ exitCode: 3 });
    expect(t.tips()).toEqual(before);
    expect(f.calls().filter((c) => c.args[1] === "rebase")).toEqual([]);
    expect(git(t.dirs[1]!, "status", "--porcelain")).toBe("");
  });

  it("a dirty worktree refused twice blocks the job and names the worktree", async () => {
    const t = await stack();
    t.fix(1, { "fix.txt": "f\n" });
    writeFileSync(join(t.dirs[1]!, "leftover.txt"), "x\n");
    await expect(restack(t.project, await t.reload(), 1, undefined, opts)).rejects.toMatchObject({ exitCode: 3 });
    await expect(restack(t.project, await t.reload(), 1, undefined, opts)).rejects.toMatchObject({ exitCode: 4 });
    expect((await t.reload()).state).toBe("blocked");
    const text = readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8");
    expect(text).toContain(t.dirs[1]!);
    expect(text).toContain("leftover.txt");
  });

  it("a conflict reports the worktree and the files", async () => {
    const t = await stack([{ "shared.txt": "a\n" }, { "shared.txt": "b\n" }, { "c.txt": "c\n" }]);
    t.fix(1, { "shared.txt": "changed\n" });
    const r = await restack(t.project, await t.reload(), 1, undefined, opts);
    expect(r).toEqual({ status: "conflict", worktree: t.dirs[1], files: ["shared.txt"] });
  });

  it("abort restores every branch to its previous commit", async () => {
    // slice 2 rebases cleanly, slice 3 conflicts: abort must also undo slice 2
    const t = await stack([{ "shared.txt": "a\n" }, { "b.txt": "b\n" }, { "shared.txt": "c\n" }]);
    t.fix(1, { "shared.txt": "changed\n" });
    const before = t.tips();
    const r = await restack(t.project, await t.reload(), 1, undefined, opts);
    expect(r).toMatchObject({ status: "conflict", worktree: t.dirs[2] });
    expect(t.tips()[1]).not.toBe(before[1]);
    expect(await restack(t.project, await t.reload(), 1, "abort", opts)).toEqual({ status: "done" });
    expect(t.tips().slice(1)).toEqual(before.slice(1));
    expect(git(t.dirs[2]!, "status", "--porcelain")).toBe("");
    expect(existsSync(join(t.dirs[2]!, ".git"))).toBe(true);
  });

  it("a conflict resolved by the agent continues; a second conflict aborts and blocks the job", async () => {
    const edits: Edit[] = [{ "shared.txt": "a\n" }, { "shared.txt": "b\n" }, { "c.txt": "c\n" }];
    const ok = await stack(edits);
    ok.fix(1, { "shared.txt": "changed\n" });
    await restack(ok.project, await ok.reload(), 1, undefined, opts);
    writeFileSync(join(ok.dirs[1]!, "shared.txt"), "resolved\n");
    git(ok.dirs[1]!, "add", "shared.txt");
    expect(await restack(ok.project, await ok.reload(), 1, "continue", opts)).toEqual({ status: "done" });
    expect(readFileSync(join(ok.dirs[2]!, "shared.txt"), "utf8")).toBe("resolved\n");
    expect((await ok.reload()).slices.map((s) => s.state)).toEqual(["stale", "stale", "stale"]);

    const t = await stack(edits);
    t.fix(1, { "shared.txt": "changed\n" });
    const before = t.tips();
    await restack(t.project, await t.reload(), 1, undefined, opts);
    // the agent's attempt leaves the conflict unresolved
    await expect(restack(t.project, await t.reload(), 1, "continue", opts)).rejects.toMatchObject({ exitCode: 4 });
    const job = await t.reload();
    expect(job.state).toBe("blocked");
    expect(t.tips().slice(1)).toEqual(before.slice(1));
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("shared.txt");
  });
});

describe("C1: restack before the job is published", () => {
  it("review findings on slice 1, fix-done, restack: works without gh stack (no initStack, no gh call)", async () => {
    const t = await stack();
    const f = fakeGh();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, round: 1, pendingFixes: [1] }));
    t.fix(1, { "fix.txt": "fixed\n" });
    writeFixReport(t.project, await t.reload(), 1);
    await finishFix(t.project, await t.reload(), 1);
    expect(needsRestack(await t.reload())).toBe(1);
    expect(await restack(t.project, await t.reload(), 1, undefined, opts)).toEqual({ status: "done" });
    expect(f.calls()).toEqual([]);
    for (const d of t.dirs) expect(readFileSync(join(d, "fix.txt"), "utf8")).toBe("fixed\n");
    const job = await t.reload();
    expect(needsRestack(job)).toBeNull();
    expect(job.slices[2]!.parentCommit).toBe(t.tips()[1]);
    expect(existsSync(join(t.project.jobsDir, t.job.id, "restack.json"))).toBe(false);
  });

  it("through the CLI the same restack exits 0 (no StackError exit 4)", async () => {
    const t = await stack();
    fakeGh();
    t.fix(1, { "fix.txt": "f\n" });
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 1 ? { ...s, headCommit: t.tips()[0]! } : s)) }));
    const err: string[] = [];
    expect(await main(["restack", t.job.id, "1"], { cwd: t.repo, out: () => {}, err: (s) => err.push(s) })).toBe(0);
  });
});

describe("follow-up 3: a git rebase failure that is not a conflict", () => {
  it("puts every branch back and blocks with git's message instead of asking an agent to resolve nothing", async () => {
    const t = await stack();
    t.fix(1, { "fix.txt": "f\n" });
    const before = t.tips();
    // a stale index.lock makes git refuse to rebase slice 2 without any conflict
    const lock = join(git(t.dirs[1]!, "rev-parse", "--path-format=absolute", "--git-dir"), "index.lock");
    writeFileSync(lock, "");
    await expect(restack(t.project, await t.reload(), 1, undefined, opts)).rejects.toMatchObject({ exitCode: 4 });
    expect((await t.reload()).state).toBe("blocked");
    expect(existsSync(join(t.project.jobsDir, t.job.id, "restack.json"))).toBe(false);
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("index.lock");
    rmSync(lock);
    expect(t.tips()).toEqual(before);
  });
});

describe("gate attempts across restacks", () => {
  it("fail, fix, restack, re-gate fail still leaves retries (maxRounds 2)", async () => {
    const t = await stack();
    const sha = (await import("../src/config.js")).loadConfig;
    const { sha256 } = await sha(t.project);
    expect(sha256).toBeTruthy();
    for (const n of [1, 2, 3]) await gate(t.project, await t.reload(), n); // three passes
    expect((await t.reload()).slices.map((s) => s.attempt)).toEqual([0, 0, 0]);
    // a failing check from now on
    writeFileSync(join(t.repo, ".vost", "config.json"), JSON.stringify(baseConfig({ maxRounds: 2, checks: [{ name: "bad", run: "false", timeoutSec: 30 }] })));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, pendingFixes: [1] }));
    t.fix(1, { "fix.txt": "f\n" });
    writeFixReport(t.project, await t.reload(), 1);
    await finishFix(t.project, await t.reload(), 1);
    await restack(t.project, await t.reload(), 1, undefined, opts);
    expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("fail");
    const s1 = (await t.reload()).slices[0]!;
    expect(s1).toMatchObject({ attempt: 1, state: "building", gateLog: 2 });
    const { nextActions } = await import("../src/next.js");
    const { loadConfig } = await import("../src/config.js");
    const a = nextActions([await t.reload()], (await loadConfig(t.project)).config, [], { project: t.project, pluginRoot: "/p" });
    expect(a[0]).toMatchObject({ kind: "agent", agent: "vost:slice-lead" });
  });
});

describe("exit check: a defect planted in slice 1", () => {
  it("the fix lands in slice 1, slices 2 and 3 contain it and every gate passed for the new commits", async () => {
    const t = await stack();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, round: 1, pendingFixes: [1] }));
    t.fix(1, { "fix.txt": "fixed\n" });
    writeFixReport(t.project, await t.reload(), 1);
    await finishFix(t.project, await t.reload(), 1);
    expect(needsRestack(await t.reload())).toBe(1);
    await restack(t.project, await t.reload(), 1, undefined, opts);
    await expect(startReview(t.project, await t.reload())).rejects.toMatchObject({ exitCode: 3 });
    for (const n of [1, 2, 3]) expect((await gate(t.project, await t.reload(), n)).verdict).toBe("pass");
    const job = await t.reload();
    expect(job.slices.map((s) => s.gate?.commit)).toEqual(t.tips());
    for (const d of t.dirs) expect(readFileSync(join(d, "fix.txt"), "utf8")).toBe("fixed\n");
    expect((await startReview(t.project, job)).state).toBe("reviewing");
  });

  it("a fix with no new commit is refused once, then blocks the job", async () => {
    const t = await stack();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, round: 1, pendingFixes: [2] }));
    await expect(finishFix(t.project, await t.reload(), 2)).rejects.toMatchObject({ exitCode: 3 });
    await expect(finishFix(t.project, await t.reload(), 2)).rejects.toMatchObject({ exitCode: 4 });
    expect((await t.reload()).state).toBe("blocked");
  });
});
