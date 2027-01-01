import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { gateValid } from "../src/gate.js";
import { jobDir, listJobs, resolveJob, updateJob } from "../src/job/store.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";

cleanupAfterEach();

const sha = "a".repeat(64);
/** job.json as the Phase 7 build wrote it: none of the fields added later (cost budget, feedback) and no createdByFactory on the PR. */
const phase7 = (id: string, state: string, slice: Record<string, unknown>) => ({
  schemaVersion: 1,
  id,
  title: "Export CSV",
  source: { type: "text", ref: "inline", sha256: sha },
  base: "main",
  state,
  resumeState: null,
  approvals: { design: { sha256: sha, at: "2026-12-30T10:00:00Z" }, plan: { sha256: sha, at: "2026-12-30T10:05:00Z" } },
  allowedProtected: [],
  round: 0,
  pendingFixes: [],
  slices: [{ n: 1, title: "s1", branch: "feature/s1", worktree: "../.worktrees-x/feature/s1", surfaces: [], parentCommit: null, headCommit: null, state: "pending", attempt: 0, gateLog: null, extraRounds: 0, gate: null, pr: null, ...slice }],
  costUsd: null,
  createdAt: "2026-12-30T10:00:00Z",
  updatedAt: "2026-12-30T10:10:00Z",
});

describe("update from v0.1.0", () => {
  it("an unfinished job written by the Phase 7 schema loads and continues", async () => {
    const t = await makeProject(undefined, 1);
    const file = join(jobDir(t.project, t.job.id), "job.json");
    writeFileSync(file, JSON.stringify(phase7(t.job.id, "building", {})));
    const loaded = await resolveJob(t.project, t.job.id);
    expect(loaded).toMatchObject({ state: "building", feedbackCycle: 0, pendingFeedback: false, costExtraUsd: 0, costBlocked: false });

    const out: string[] = [];
    const code = await main(["next", "--json"], { cwd: t.repo, out: (s) => void out.push(s), err: () => undefined });
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject([{ jobId: t.job.id, kind: "cli", args: ["prepare", t.job.id, "1"] }]);
    // the file is still readable by the new build after being rewritten
    expect(JSON.parse(readFileSync(file, "utf8")).schemaVersion).toBe(1);
  });

  it("a Phase 7 job waiting in pr_review (PR without createdByFactory) still shows its status", async () => {
    const t = await makeProject(undefined, 1);
    const file = join(jobDir(t.project, t.job.id), "job.json");
    writeFileSync(file, JSON.stringify(phase7(t.job.id, "pr_review", { state: "passed", pr: { number: 7, url: "https://github.com/acme/widgets/pull/7" } })));
    fakeGh(); // the fake has no PR: the refresh warns and keeps the last known state
    process.env.VOST_GH = FAKE_GH;
    try {
      const out: string[] = [];
      const err: string[] = [];
      expect(await main(["status", t.job.id, "--json"], { cwd: t.repo, out: (s) => void out.push(s), err: (s) => void err.push(s) })).toBe(0);
      expect(JSON.parse(out.join(""))).toMatchObject({ state: "pr_review", waitingFor: "review the PRs, then merge or send feedback" });
      expect(err.join("")).toContain("was not found on GitHub");
    } finally {
      delete process.env.VOST_GH;
    }
  });
});

describe("update from 1.2.0", () => {
  it("a job without the 1.3.0 fields loads, and its whole-file gate hash is still accepted", async () => {
    const t = await makeProject(undefined, 1);
    const file = join(jobDir(t.project, t.job.id), "job.json");
    const { sha256, gateSha256 } = await loadConfig(t.project);
    const gate = { verdict: "pass", commit: "h", parent: "p", configSha256: sha256 };
    writeFileSync(file, JSON.stringify(phase7(t.job.id, "building", { state: "passed", parentCommit: "p", headCommit: "h", gate })));
    const loaded = await resolveJob(t.project, t.job.id);
    expect(loaded).toMatchObject({ settings: null, publishedLocally: false, runs: [], reviewers: null, fast: false, fastPathExit: null, reviewedHeads: null });
    expect(gateValid(loaded.slices[0]!, gateSha256, sha256)).toBe(true);
    expect(gateValid(loaded.slices[0]!, gateSha256)).toBe(false);
  });
});

describe("projects", () => {
  it("two projects at the same time do not see each other's jobs", async () => {
    const a = await makeProject(undefined, 1);
    const b = await makeProject(undefined, 1);
    expect((await listJobs(a.project)).map((j) => j.id)).toEqual([a.job.id]);
    expect((await listJobs(b.project)).map((j) => j.id)).toEqual([b.job.id]);
    await updateJob(b.project, b.job.id, (j) => ({ ...j, state: "cancelled" }));
    const out: string[] = [];
    await main(["status", "--json"], { cwd: a.repo, out: (s) => void out.push(s), err: () => undefined });
    expect(JSON.parse(out.join(""))).toMatchObject([{ id: a.job.id, state: "building" }]);
  });
});
