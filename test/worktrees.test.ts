import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { updateJob } from "../src/job/store.js";
import { ensureWorktree, prepareSlice, removeWorktrees, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";

cleanupAfterEach();

async function ready() {
  const p = await makeProject();
  const s1 = await prepareSlice(p.project, p.job, 1);
  return { ...p, s1, dir1: worktreePath(p.project, s1) };
}

function commitIn(dir: string, file: string, text = "x\n") {
  writeFileSync(join(dir, file), text);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", `add ${file}`);
  return git(dir, "rev-parse", "HEAD");
}

describe("worktrees", () => {
  it("creates the worktree outside the repo, from the base, and records the commits", async () => {
    const { repo, s1, dir1 } = await ready();
    expect(s1.worktree).toMatch(/^\.\.\/\.worktrees-.+\/feature\/s1$/);
    expect(existsSync(join(dir1, "README.md"))).toBe(true);
    expect(dir1.startsWith(repo)).toBe(false);
    expect(s1.parentCommit).toBe(git(repo, "rev-parse", "main"));
    expect(s1.headCommit).toBe(s1.parentCommit);
    expect(s1.state).toBe("building");
  });

  it("slice 2 is refused until slice 1 has passed", async () => {
    const { project, reload } = await ready();
    await expect(prepareSlice(project, await reload(), 2)).rejects.toThrow(/slice 1 has not passed/);
  });

  it("slice 2 starts at slice 1's head commit", async () => {
    const { project, reload, dir1 } = await ready();
    const head = commitIn(dir1, "one.txt");
    await updateJob(project, (await reload()).id, (j) => ({
      ...j,
      slices: j.slices.map((s) =>
        s.n === 1 ? { ...s, state: "passed" as const, headCommit: head, gate: { verdict: "pass" as const, commit: head, parent: s.parentCommit!, configSha256: "c" } } : s,
      ),
    }));
    const s2 = await prepareSlice(project, await reload(), 2);
    expect(s2.parentCommit).toBe(head);
    expect(existsSync(join(worktreePath(project, s2), "one.txt"))).toBe(true);
  });

  it("a failing setup command blocks the job and keeps the log", async () => {
    const { project, job, reload } = await makeProject(baseConfig({ setup: ["echo setting-up", 'case "$PWD" in *feature*) echo oops >&2; exit 3;; esac'] }));
    await expect(prepareSlice(project, job, 1)).rejects.toThrow(/setup failed/);
    const after = await reload();
    expect(after.state).toBe("blocked");
    expect(after.resumeState).toBe("building");
    const log = readFileSync(join(project.jobsDir, job.id, "slices", "1", "setup.log"), "utf8");
    expect(log).toContain("setting-up");
    expect(log).toContain("oops");
    expect(readFileSync(join(project.jobsDir, job.id, "blocked.md"), "utf8")).toContain("setup command failed");
  });

  it("running prepare twice reuses the worktree", async () => {
    const { project, reload, dir1, s1 } = await ready();
    const head = commitIn(dir1, "work.txt");
    const again = await prepareSlice(project, await reload(), 1);
    expect(again.parentCommit).toBe(s1.parentCommit);
    expect(git(dir1, "rev-parse", "HEAD")).toBe(head);
  });

  it("a deleted worktree folder is restored with its commits", async () => {
    const { project, reload, dir1 } = await ready();
    const head = commitIn(dir1, "work.txt");
    rmSync(dir1, { recursive: true, force: true });
    const dir = await ensureWorktree(project, await reload(), 1);
    expect(dir).toBe(dir1);
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(dir, "work.txt"))).toBe(true);
  });

  it("removeWorktrees keeps a worktree with uncommitted changes", async () => {
    const { project, reload, dir1 } = await ready();
    const dirty = await ensureWorktree(project, await reload(), 1);
    expect(dirty).toBe(dir1);
    writeFileSync(join(dir1, "scratch.txt"), "wip\n");
    const r1 = await removeWorktrees(project, await reload());
    expect(r1).toEqual({ removed: [], kept: [dir1] });
    expect(existsSync(dir1)).toBe(true);
    rmSync(join(dir1, "scratch.txt"));
    const r2 = await removeWorktrees(project, await reload());
    expect(r2).toEqual({ removed: [dir1], kept: [] });
    expect(existsSync(dir1)).toBe(false);
  });

  it("the main checkout's branch and files are unchanged", async () => {
    const { repo, project, reload } = await makeProject();
    const before = { branch: git(repo, "branch", "--show-current"), head: git(repo, "rev-parse", "HEAD"), status: git(repo, "status", "--porcelain") };
    await prepareSlice(project, await reload(), 1);
    expect(git(repo, "branch", "--show-current")).toBe(before.branch);
    expect(git(repo, "rev-parse", "HEAD")).toBe(before.head);
    expect(git(repo, "status", "--porcelain")).toBe(before.status);
  });

  it("vost prepare works from the CLI", async () => {
    const { repo, job } = await makeProject();
    const out: string[] = [];
    const code = await main(["prepare", job.id, "1", "--json"], { cwd: repo, out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    expect(JSON.parse(out.join("")).branch).toBe("feature/s1");
  });
});
