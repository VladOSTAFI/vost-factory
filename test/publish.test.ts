import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { jobDir, updateJob } from "../src/job/store.js";
import { publish } from "../src/publish.js";
import { worktreePath } from "../src/worktrees.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";
import { git, tmpDir } from "./helpers.js";

cleanupAfterEach();

const opts = { gh: FAKE_GH };

/** A publishing job with real worktrees, valid gate results and (for one slice) a bare remote called origin. */
async function publishing(slices = 2) {
  const t = await makeProject(undefined, slices);
  const gh = fakeGh();
  const remote = tmpDir("vost-remote-");
  git(remote, "init", "-q", "--bare");
  git(t.repo, "remote", "add", "origin", remote);
  const { gateSha256: sha256 } = await loadConfig(t.project);
  let parent = git(t.repo, "rev-parse", "main");
  for (const [i, slice] of t.job.slices.entries()) {
    const dir = worktreePath(t.project, slice);
    git(t.repo, "worktree", "add", "-q", "-b", slice.branch, dir, parent);
    writeFileSync(join(dir, `f${i + 1}.txt`), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `work for slice ${i + 1}`);
    const head = git(dir, "rev-parse", "HEAD");
    const p = parent;
    await updateJob(t.project, t.job.id, (j) => ({
      ...j,
      state: "publishing",
      slices: j.slices.map((s) => (s.n === i + 1 ? { ...s, parentCommit: p, headCommit: head, state: "passed" as const, gate: { verdict: "pass" as const, commit: head, parent: p, configSha256: sha256 } } : s)),
    }));
    parent = head;
  }
  return { ...t, gh, remote };
}

const wrote = (c: { args: string[] }) => c.args.join(" ");

describe("publish", () => {
  it("refuses when one gate result is out of date", async () => {
    const t = await publishing(2);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 2 ? { ...s, gate: { ...s.gate!, commit: "0".repeat(40) } } : s)) }));
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/slice 2 is out of date/);
    expect(t.gh.calls()).toEqual([]);
    expect((await t.reload()).state).toBe("publishing");
  });

  it("refuses when a worktree moved after its gate", async () => {
    const t = await publishing(1);
    const dir = worktreePath(t.project, t.job.slices[0]!);
    writeFileSync(join(dir, "late.txt"), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "late");
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/out of date/);
  });

  it("refuses outside the publishing state", async () => {
    const t = await publishing(1);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building" }));
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/not publishing/);
  });

  it("a two-slice job gets a stack of draft PRs in order and moves to pr_review", async () => {
    const t = await publishing(2);
    const job = await publish(t.project, t.job, opts);
    expect(job.state).toBe("pr_review");
    expect(t.gh.prs().map((p) => [p.headRefName, p.baseRefName, p.isDraft])).toEqual([
      ["feature/s1", "main", true],
      ["feature/s2", "feature/s1", true],
    ]);
    expect(job.slices.map((s) => s.pr?.number)).toEqual([1, 2]);
    expect(t.gh.prs()[1]!.title).toBe("s2");
    expect(t.gh.prs()[0]!.body).toContain("## What changed");
    expect(t.gh.calls().some((c) => c.args[0] === "stack" && c.args[1] === "submit")).toBe(true);
  });

  it("never passes --open", async () => {
    for (const n of [1, 2]) {
      const t = await publishing(n);
      await publish(t.project, t.job, opts);
      expect(t.gh.calls().filter((c) => c.args.includes("--open")), `${n} slices`).toEqual([]);
      expect(t.gh.calls().filter((c) => c.args.includes("ready") || c.args.includes("merge"))).toEqual([]);
    }
  });

  it("a one-slice job gives one draft PR, pushed first, without gh stack", async () => {
    const t = await publishing(1);
    const job = await publish(t.project, t.job, opts);
    expect(job.state).toBe("pr_review");
    expect(t.gh.prs()).toHaveLength(1);
    expect(t.gh.prs()[0]).toMatchObject({ isDraft: true, baseRefName: "main", headRefName: "feature/s1" });
    const calls = t.gh.calls().map(wrote);
    expect(calls.some((c) => c.startsWith("pr create --draft"))).toBe(true);
    expect(calls.some((c) => c.startsWith("stack"))).toBe(false);
    expect(git(t.remote, "rev-parse", "--verify", "refs/heads/feature/s1")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("a failure after the first of three PRs: the second run creates only the missing two", async () => {
    const t = await publishing(3);
    process.env.FAKE_GH_SUBMIT_FAIL_AFTER = "1";
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/exit 4/);
    let job = await t.reload();
    expect(job.state).toBe("publishing");
    expect(job.slices.map((s) => s.pr?.number ?? null)).toEqual([1, null, null]);
    expect(t.gh.prs()).toHaveLength(1);

    delete process.env.FAKE_GH_SUBMIT_FAIL_AFTER;
    job = await publish(t.project, job, opts);
    expect(job.state).toBe("pr_review");
    expect(t.gh.prs().map((p) => p.number)).toEqual([1, 2, 3]);
    expect(job.slices.map((s) => s.pr?.number)).toEqual([1, 2, 3]);
  });

  it("a PR the user marked ready stays ready", async () => {
    const t = await publishing(2);
    process.env.FAKE_GH_SUBMIT_FAIL_AFTER = "1";
    await expect(publish(t.project, t.job, opts)).rejects.toThrow();
    t.gh.editPrs((prs) => void (prs[0]!.isDraft = false));
    delete process.env.FAKE_GH_SUBMIT_FAIL_AFTER;
    const job = await publish(t.project, await t.reload(), opts);
    expect(job.state).toBe("pr_review");
    expect(t.gh.prs().map((p) => p.isDraft)).toEqual([false, true]);
    expect(t.gh.calls().filter((c) => c.args[0] === "pr" && c.args[1] === "ready")).toEqual([]);
  });

  it("a new PR that is not a draft blocks the job", async () => {
    const t = await publishing(2);
    process.env.FAKE_GH_SUBMIT_READY = "1";
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/not a draft/);
    const job = await t.reload();
    expect(job.state).toBe("blocked");
    expect(job.resumeState).toBe("publishing");
    expect(job.slices.map((s) => s.pr?.number)).toEqual([1, 2]);
  });

  it("a submit that fails after creating a non-draft PR blocks the job, now and not only on rerun", async () => {
    const t = await publishing(3);
    process.env.FAKE_GH_SUBMIT_READY = "1";
    process.env.FAKE_GH_SUBMIT_FAIL_AFTER = "1";
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/not a draft.*submit also failed/);
    const job = await t.reload();
    expect(job.state).toBe("blocked");
    expect(job.slices[0]!.pr).toMatchObject({ number: 1, createdByFactory: true });
  });

  it("rewrites titles and bodies from the ledger without leaking the job ID, .vost or local paths", async () => {
    const t = await publishing(2);
    writeFileSync(
      join(jobDir(t.project, t.job.id), "ledger.md"),
      `# Slice 1: s1\nTask 1: Ruling: keep CSV quoting, thanks @octocat (see ${t.project.root}/.vost/jobs/${t.job.id})\n# Slice 2: s2\nTask 1: Ruling: slice two only\n`,
    );
    await publish(t.project, t.job, opts);
    const [a, b] = t.gh.prs();
    expect(a!.body).toContain("keep CSV quoting");
    expect(a!.body).not.toContain("slice two only");
    expect(b!.body).toContain("slice two only");
    for (const p of t.gh.prs()) {
      expect(p.body).not.toContain(t.job.id);
      expect(p.body).not.toContain(".vost");
      expect(p.body).not.toContain(t.project.root);
    }
  });
});
