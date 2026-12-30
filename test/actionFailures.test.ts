import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { actionFailureFile } from "../src/actionFailures.js";
import { updateJob } from "../src/job/store.js";
import { startJob } from "../src/start.js";
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";

cleanupAfterEach();

async function cli(cwd: string, args: string[], stdin = "") {
  const err: string[] = [];
  const code = await main(args, { cwd, out: () => {}, err: (s) => err.push(s), stdin: async () => stdin });
  return { code, err: err.join("") };
}

describe("C2: a runner action that fails twice in a row blocks its job", () => {
  it("review-start refused (no valid gate) once is recorded, the second time blocks with the CLI's message; answer clears it", async () => {
    const t = await makeProject();
    const first = await cli(t.repo, ["review-start", t.job.id]);
    expect(first.code).toBe(3);
    expect(existsSync(actionFailureFile(t.project, t.job.id))).toBe(true);
    expect((await t.reload()).state).toBe("building");

    const second = await cli(t.repo, ["review-start", t.job.id]);
    expect(second.code).toBe(4);
    expect((await t.reload()).state).toBe("blocked");
    const md = readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8");
    expect(md).toContain("vost review-start");
    expect(md).toContain("no valid gate PASS");
    expect(existsSync(actionFailureFile(t.project, t.job.id))).toBe(false);

    expect((await cli(t.repo, ["answer", t.job.id], "try again")).code).toBe(0);
    expect((await t.reload()).state).toBe("building");
    // the record is gone: the next refusal is a first one again
    expect((await cli(t.repo, ["review-start", t.job.id])).code).toBe(3);
    expect((await t.reload()).state).toBe("building");
  });

  it("a success in between clears the record", async () => {
    const t = await makeProject();
    expect((await cli(t.repo, ["review-start", t.job.id])).code).toBe(3);
    expect((await cli(t.repo, ["prepare", t.job.id, "1"])).code).toBe(0);
    expect(existsSync(actionFailureFile(t.project, t.job.id))).toBe(false);
    expect((await cli(t.repo, ["review-start", t.job.id])).code).toBe(3);
    expect((await t.reload()).state).toBe("building");
  });

  it("two different failing actions are not counted together", async () => {
    const t = await makeProject();
    expect((await cli(t.repo, ["review-start", t.job.id])).code).toBe(3);
    expect((await cli(t.repo, ["fix-done", t.job.id, "1"])).code).toBe(3);
    expect((await t.reload()).state).toBe("building");
  });

  it("publish refused twice (stale gate) blocks instead of looping", async () => {
    const t = await makeProject();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "publishing" }));
    expect((await cli(t.repo, ["publish", t.job.id])).code).toBe(3);
    expect((await cli(t.repo, ["publish", t.job.id])).code).toBe(4);
    expect((await t.reload()).state).toBe("blocked");
  });
});

describe("C2: start checks the approvals before the baseline", () => {
  it("an edited plan blocks the queued job without running the baseline; /vost:approve re-approves it", async () => {
    const t = await makeProject(undefined, 1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "queued" }));
    writeFileSync(join(t.project.jobsDir, t.job.id, "plan.md"), `${readFileSync(join(t.project.jobsDir, t.job.id, "plan.md"), "utf8")}\nmore\n`);
    await expect(startJob(t.project, await t.reload())).rejects.toMatchObject({ exitCode: 4 });
    expect(existsSync(join(t.project.jobsDir, t.job.id, "baseline.log"))).toBe(false);
    expect(existsSync(join(t.project.vostDir, "baseline.json"))).toBe(false);
    const job = await t.reload();
    expect(job).toMatchObject({ state: "blocked", resumeState: "queued", approvalBlocked: true });
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("design.md/plan.md changed after approval");
    const out: string[] = [];
    expect(await main(["approve", t.job.id], { cwd: t.repo, out: (s) => out.push(s), err: () => {} })).toBe(0);
    expect(out.join("")).toContain("Approved the plan");
    expect(await t.reload()).toMatchObject({ state: "queued", approvalBlocked: false });
    expect((await startJob(t.project, await t.reload())).state).toBe("building");
  });
});

describe("C2: prepare adopts its own leftover", () => {
  it("a branch and worktree created by an interrupted prepare (at the expected parent, not in job.json) are adopted", async () => {
    const t = await makeProject(undefined, 1);
    const slice = t.job.slices[0]!;
    const dir = worktreePath(t.project, slice);
    const base = git(t.repo, "rev-parse", "main");
    git(t.repo, "worktree", "add", "-q", "-b", slice.branch, dir, base);
    const s = await prepareSlice(t.project, await t.reload(), 1);
    expect(s).toMatchObject({ parentCommit: base, headCommit: base, state: "building" });
  });

  it("only the branch left (folder gone): the worktree is added back for it", async () => {
    const t = await makeProject(undefined, 1);
    const slice = t.job.slices[0]!;
    git(t.repo, "branch", slice.branch, "main");
    const s = await prepareSlice(t.project, await t.reload(), 1);
    expect(existsSync(join(worktreePath(t.project, s), ".git"))).toBe(true);
  });

  it("a branch with commits of its own is still refused", async () => {
    const t = await makeProject(undefined, 1);
    const slice = t.job.slices[0]!;
    const dir = worktreePath(t.project, slice);
    git(t.repo, "worktree", "add", "-q", "-b", slice.branch, dir, "main");
    writeFileSync(join(dir, "x.txt"), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "someone else's work");
    await expect(prepareSlice(t.project, await t.reload(), 1)).rejects.toThrow(/never reuses a branch/);
  });
});
