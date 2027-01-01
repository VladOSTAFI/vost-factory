import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { startFeedback } from "../src/feedback.js";
import { currentAnswer } from "../src/job/answers.js";
import { main } from "../src/cli.js";
import { transition } from "../src/job/transitions.js";
import { jobDir, updateJob } from "../src/job/store.js";
import { publish } from "../src/publish.js";
import { worktreePath } from "../src/worktrees.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";
import { git, tmpDir } from "./helpers.js";

cleanupAfterEach();

const opts = { gh: FAKE_GH };

/** A publishing job with real worktrees, valid gate results and (for one slice) a bare remote called origin. */
async function publishing(slices = 2, withRemote = true) {
  const t = await makeProject(undefined, slices);
  const gh = fakeGh();
  const remote = tmpDir("vost-remote-");
  if (withRemote) {
    git(remote, "init", "-q", "--bare");
    git(t.repo, "remote", "add", "origin", remote);
  }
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

async function answerJob(project: { root: string }, job: { id: string }, text: string) {
  const file = join(project.root, "answer.md");
  writeFileSync(file, text);
  const code = await main(["answer", job.id, "--text-file", file], { cwd: project.root, out: () => {}, err: () => {}, stdin: async () => "" });
  expect(code).toBe(0);
}

const setPublish = (t: { repo: string }, publish: "github" | "local") => {
  const file = join(t.repo, ".vost", "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), publish }, null, 2));
};

describe("publish in local mode", () => {
  it("finishes a job without a remote: done, branches intact, ledger in stack order, no gh and no push", async () => {
    const t = await publishing(2, false);
    setPublish(t, "local");
    const before = t.job.slices.map((s) => git(t.repo, "rev-parse", s.branch));
    const job = await publish(t.project, t.job, opts);
    expect(job.state).toBe("done");
    expect(job.publishedLocally).toBe(true);
    expect(t.gh.calls()).toEqual([]);
    expect(t.job.slices.map((s) => git(t.repo, "rev-parse", s.branch))).toEqual(before);
    expect(before).toEqual(job.slices.map((s) => s.headCommit));
    const ledger = readFileSync(join(jobDir(t.project, t.job.id), "ledger.md"), "utf8");
    expect(ledger).toContain("Finished locally");
    expect(ledger.indexOf("feature/s1")).toBeLessThan(ledger.indexOf("feature/s2"));
    for (const s of job.slices) expect(existsSync(worktreePath(t.project, s))).toBe(true);
  });

  it("is refused when a branch moved off its recorded head", async () => {
    const t = await publishing(2, false);
    setPublish(t, "local");
    const other = git(t.repo, "rev-parse", "main");
    git(worktreePath(t.project, t.job.slices[0]!), "checkout", "-q", "--detach");
    git(t.repo, "update-ref", "refs/heads/feature/s1", other);
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/branch feature\/s1 is at/);
    expect((await t.reload()).state).toBe("publishing");
  });

  it("is refused when the branches do not form the stack", async () => {
    const t = await publishing(2, false);
    setPublish(t, "local");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 2 ? { ...s, parentCommit: "0".repeat(40), gate: { ...s.gate!, parent: "0".repeat(40) } } : s)) }));
    await expect(publish(t.project, t.job, opts)).rejects.toThrow(/do not match the recorded stack/);
    expect((await t.reload()).state).toBe("publishing");
  });

  it("is refused when an open slice already has a PR on GitHub, naming it and the setting", async () => {
    const t = await publishing(2, false);
    setPublish(t, "local");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === 2 ? { ...s, pr: { number: 42, url: "https://github.com/a/b/pull/42" } } : s)) }));
    const err = await publish(t.project, await t.reload(), opts).then(
      () => null,
      (e: unknown) => e as Error & { exitCode?: number },
    );
    expect(err?.message).toMatch(/#42/);
    expect(err?.message).toMatch(/"publish" back to "github"/);
    expect(err?.message).toContain(".vost/config.json");
    expect(err?.exitCode).toBe(3);
    expect((await t.reload()).state).toBe("publishing");
    expect(t.gh.calls()).toEqual([]);
    const ledger = join(jobDir(t.project, t.job.id), "ledger.md");
    expect(existsSync(ledger) ? readFileSync(ledger, "utf8") : "").not.toContain("Finished locally");
  });

  it("github mode with no remote never reaches done", async () => {
    const t = await publishing(1, false);
    writeFileSync(t.gh.script, JSON.stringify([{ match: "pr ", code: 1, stderr: "none of the git remotes point to a GitHub repository" }]));
    await expect(publish(t.project, t.job, opts)).rejects.toThrow();
    expect((await t.reload()).state).toBe("publishing");
  });

  it("switching a blocked github job to local and answering ends in done", async () => {
    const t = await publishing(2, false);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "blocked", resumeState: "publishing" }));
    setPublish(t, "local");
    await answerJob(t.project, await t.reload(), "publish it locally");
    expect((await t.reload()).state).toBe("publishing");
    const job = await publish(t.project, await t.reload(), opts);
    expect(job.state).toBe("done");
    expect(t.gh.calls()).toEqual([]);
  });

  it("only publishing can go to done locally, and a locally finished job cannot be cancelled", async () => {
    const t = await publishing(1, false);
    setPublish(t, "local");
    const job = await publish(t.project, t.job, opts);
    const facts = { localPublished: true };
    for (const from of ["building", "reviewing", "pr_review", "blocked"] as const) {
      expect(() => transition({ ...t.job, state: from, resumeState: "publishing" }, "done", facts), from).toThrow();
    }
    expect(() => transition(job, "cancelled", {})).toThrow(/finished/);
  });

  it("feedback on a locally finished job returns it to building without gh; an earlier answer is ignored", async () => {
    const t = await publishing(2, false);
    setPublish(t, "local");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "blocked", resumeState: "publishing" }));
    await answerJob(t.project, await t.reload(), "old answer");
    await publish(t.project, await t.reload(), opts);
    const dir1 = worktreePath(t.project, t.job.slices[0]!);
    git(t.repo, "worktree", "remove", "--force", dir1);
    expect(existsSync(dir1)).toBe(false);
    const r = await startFeedback(t.project, await t.reload(), "rename the thing", null, opts);
    expect(r.job).toMatchObject({ state: "building", pendingFeedback: true, round: 0, feedbackCycle: 1, publishedLocally: false });
    expect(existsSync(dir1)).toBe(true);
    expect(t.gh.calls()).toEqual([]);
    expect(await currentAnswer(t.project, r.job)).toBeNull();
  });

  it("feedback is refused on a done job that was not finished locally", async () => {
    const t = await publishing(1, false);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "done" }));
    await expect(startFeedback(t.project, await t.reload(), "x", null, opts)).rejects.toThrow(/nothing left to change/);
  });
});
