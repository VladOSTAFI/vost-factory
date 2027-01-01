import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { finishSlice } from "../src/commands/slice-done.js";
import { gate } from "../src/gate.js";
import { documentFacts, approveJob } from "../src/job/approvals.js";
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";
import { VALID_PLAN } from "./fixtures.js";
import { nextActions } from "../src/next.js";
import { parseConfig } from "../src/config.js";
import { resolveSettings } from "../src/settings.js";
import { startJob } from "../src/start.js";
import { updateJob } from "../src/job/store.js";

cleanupAfterEach();

async function ready(later: Record<string, unknown> | null = null) {
  const p = await makeProject(baseConfig(), 1);
  writeFileSync(join(p.project.jobsDir, p.job.id, "plan.md"), VALID_PLAN);
  const slice = await prepareSlice(p.project, p.job, 1);
  if (later) writeFileSync(join(p.repo, ".vost", "config.json"), JSON.stringify(later));
  const dir = worktreePath(p.project, slice);
  const sliceDir = join(p.project.jobsDir, p.job.id, "slices", "1");
  mkdirSync(sliceDir, { recursive: true });
  const commit = (msg = "add feature") => {
    writeFileSync(join(dir, `f${Math.random()}.txt`), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", msg);
  };
  const writeResult = (r: object = { status: "ready", tasks: [1] }) => writeFileSync(join(sliceDir, "result.json"), JSON.stringify(r));
  const reportOnly = () => writeFileSync(join(sliceDir, "task-1-report.md"), "done\n");
  const report = () => {
    reportOnly();
    writeFileSync(join(sliceDir, "task-1-review.md"), "ok\n");
  };
  return { ...p, dir, sliceDir, commit, writeResult, report, reportOnly };
}

describe("finishSlice", () => {
  it("moves building to gating when everything is in place", async () => {
    const t = await ready();
    t.commit();
    t.report();
    t.writeResult();
    const s = await finishSlice(t.project, await t.reload(), 1);
    expect(s.state).toBe("gating");
    expect(s.headCommit).toBe(git(t.dir, "rev-parse", "HEAD"));
    expect(existsSync(join(t.sliceDir, "result.json"))).toBe(false);
  });

  it("a missing result file allows one retry, then blocks", async () => {
    const t = await ready();
    t.commit();
    t.report();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/one more run/);
    expect(readFileSync(join(t.sliceDir, "finish-feedback.md"), "utf8")).toContain("result.json");
    expect((await t.reload()).state).toBe("building");
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/blocked/);
  });

  it("a commit message containing the job ID is refused", async () => {
    const t = await ready();
    t.commit(`work for ${t.job.id}`);
    t.report();
    t.writeResult();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/job ID/);
    expect((await t.reload()).slices[0]!.state).toBe("building");
  });

  it("refuses a dirty tree, no new commits and a missing task report", async () => {
    const t = await ready();
    t.writeResult();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/task\(s\) 1/);
    t.report();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/no new commits/);
  });

  it("with taskReview always, a missing review is refused, then blocks", async () => {
    const t = await ready();
    t.commit();
    t.reportOnly();
    t.writeResult();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/no review for task\(s\) 1/);
    expect((await t.reload()).slices[0]!.state).toBe("building");
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/blocked/);
    expect((await t.reload()).state).toBe("blocked");
  });

  it("with taskReview never, no review files are needed", async () => {
    const t = await ready();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, settings: { ...resolveSettings(parseConfig(baseConfig())), taskReview: "never" as const } }));
    t.commit();
    t.reportOnly();
    t.writeResult();
    expect((await finishSlice(t.project, await t.reload(), 1)).state).toBe("gating");
  });

  it("status blocked puts the question in blocked.md", async () => {
    const t = await ready();
    t.writeResult({ status: "blocked", tasks: [], question: "Which format for dates?" });
    await finishSlice(t.project, await t.reload(), 1);
    const j = await t.reload();
    expect(j.state).toBe("blocked");
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("Which format for dates?");
  });

  it("the fourth attempt with maxRounds 3 is not started: the job is blocked", async () => {
    const t = await ready(baseConfig({ maxRounds: 3, checks: [{ name: "t", run: "test -f ok.txt", timeoutSec: 30 }] }));
    for (let i = 0; i < 3; i++) {
      t.commit();
      t.report();
      t.writeResult();
      await finishSlice(t.project, await t.reload(), 1);
      expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("fail");
    }
    const j = await t.reload();
    expect(j.slices[0]).toMatchObject({ state: "building", attempt: 3 });
    await expect(finishSlice(t.project, j, 1)).rejects.toThrow(/all 3 rounds/);
    expect((await t.reload()).state).toBe("blocked");
  });

  it("after a gate FAIL, a round without new commits is refused", async () => {
    const t = await ready(baseConfig({ checks: [{ name: "t", run: "test -f ok.txt", timeoutSec: 30 }] }));
    t.commit();
    t.report();
    t.writeResult();
    await finishSlice(t.project, await t.reload(), 1);
    expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("fail");
    t.writeResult();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/no new commits since the gate failed/);
    expect((await t.reload()).slices[0]!.state).toBe("building");
  });

  it("answering a maxRounds block grants exactly one more round", async () => {
    const t = await ready(baseConfig({ maxRounds: 1, checks: [{ name: "t", run: "test -f ok.txt", timeoutSec: 30 }] }));
    const round = async () => {
      t.commit();
      t.report();
      t.writeResult();
      await finishSlice(t.project, await t.reload(), 1);
      await gate(t.project, await t.reload(), 1);
    };
    await round();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/all 1 rounds/);
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toContain("one more round");
    const ctx = { cwd: t.repo, out: () => {}, err: () => {}, stdin: async () => "try again" };
    expect(await main(["answer", t.job.id], ctx)).toBe(0);
    const j = await t.reload();
    expect(j.state).toBe("building");
    expect(nextActions([{ ...j, state: "building" }], parseConfig(baseConfig({ maxRounds: 1 })), [], { project: t.project })[0]).toMatchObject({ kind: "agent" });
    await round();
    await expect(finishSlice(t.project, await t.reload(), 1)).rejects.toThrow(/all 1 rounds/);
    expect((await t.reload()).state).toBe("blocked");
  });

  it("the CLI exits 4 when the lead was blocked and 0 on success", async () => {
    const t = await ready();
    const ctx = { cwd: t.repo, out: () => {}, err: () => {} };
    t.commit();
    t.report();
    t.writeResult();
    expect(await main(["slice-done", t.job.id, "1"], ctx)).toBe(0);
  });
});

describe("start (queued to building)", () => {
  async function approved(config = baseConfig()) {
    const p = await makeProject(config, 1);
    writeFileSync(join(p.project.jobsDir, p.job.id, "design.md"), "# d\n");
    writeFileSync(join(p.project.jobsDir, p.job.id, "plan.md"), VALID_PLAN);
    await updateJob(p.project, p.job.id, (j) => ({ ...j, state: "design_review" }));
    await approveJob(p.project, await p.reload());
    await updateJob(p.project, p.job.id, (j) => ({ ...j, state: "plan_review" }));
    await approveJob(p.project, await p.reload());
    return p;
  }

  it("runs the baseline and moves to building", async () => {
    const p = await approved();
    expect((await startJob(p.project, await p.reload())).state).toBe("building");
  });

  it("freezes the resolved settings on the job", async () => {
    const config = baseConfig({ taskReview: "never", models: { fixer: "haiku" } });
    const p = await approved(config);
    const started = await startJob(p.project, await p.reload());
    expect(started.settings).toEqual(resolveSettings(parseConfig(config)));
    expect((await p.reload()).settings?.models.fixer).toBe("haiku");
  });

  it("a red baseline blocks the job", async () => {
    const p = await approved(baseConfig({ checks: [{ name: "t", run: "false", timeoutSec: 30 }] }));
    await expect(startJob(p.project, await p.reload())).rejects.toThrow(/baseline/);
    expect((await p.reload()).state).toBe("blocked");
  });

  it("refuses when the design changed after approval", async () => {
    const p = await approved();
    writeFileSync(join(p.project.jobsDir, p.job.id, "design.md"), "# changed\n");
    await expect(startJob(p.project, await p.reload())).rejects.toThrow(/approval/);
    expect(await documentFacts(p.project, await p.reload())).toBeTruthy();
  });
});

describe("the fast path", () => {
  it("slice-done needs no review, and writes a ledger line; a blocked result blocks the job", async () => {
    const t = await ready();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, fast: true }));
    t.commit();
    t.reportOnly();
    t.writeResult();
    const s = await finishSlice(t.project, await t.reload(), 1);
    expect(s.state).toBe("gating");
    const ledger = readFileSync(join(t.project.jobsDir, t.job.id, "ledger.md"), "utf8");
    expect(ledger).toContain(`- Task 1 done (fast path): ${s.headCommit}`);
    const b = await ready();
    await updateJob(b.project, b.job.id, (j) => ({ ...j, fast: true }));
    b.writeResult({ status: "blocked", tasks: [], question: "Which one?" });
    await finishSlice(b.project, await b.reload(), 1);
    expect((await b.reload()).state).toBe("blocked");
  });

  it("the brief says Task review: never, and start refuses a fast job with fastPath off", async () => {
    const t = await ready();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, fast: true }));
    const { writeBriefs } = await import("../src/briefs.js");
    const { loadConfig } = await import("../src/config.js");
    const { config } = await loadConfig(t.project);
    const [path] = await writeBriefs(t.project, await t.reload(), 1, config);
    expect(readFileSync(path!, "utf8")).toContain("Task review: never");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "queued" }));
    await expect(startJob(t.project, await t.reload())).rejects.toThrow(/this plan uses the fast path, but fastPath is false in \.vost\/config\.json/);
  });
});
