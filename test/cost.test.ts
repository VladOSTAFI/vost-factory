import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeCwd, jobCosts, messageCost, overBudget, type CostOpts } from "../src/cost.js";
import type { Job } from "../src/job/schema.js";
import type { Project } from "../src/paths.js";

/** The cost of one job through the real entry point (jobCosts, as vost next calls it). */
const jobCost = async (project: Project, job: Job, opts: CostOpts = {}) => (await jobCosts(project, [job], opts)).get(job.id) ?? null;
import { jobDir } from "../src/job/store.js";
import { parseConfig } from "../src/config.js";
import { nextActions } from "../src/next.js";
import { cleanupAfterEach, baseConfig, makeProject } from "./factory.js";
import { tmpDir } from "./helpers.js";

cleanupAfterEach();

const assistant = (id: string, model: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", message: { id, model, role: "assistant", usage, content: [] } });
const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const usage = { input_tokens: 1000, output_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

async function setup(lines: (dir: string) => string[], model = "claude-opus-5-5") {
  const { project, job } = await makeProject();
  const root = tmpDir("vost-tr-");
  const folder = join(root, encodeCwd(project.root), "sess", "subagents");
  mkdirSync(folder, { recursive: true });
  const dir = jobDir(project, job.id);
  writeFileSync(join(folder, "agent-a.jsonl"), `${lines(dir).join("\n")}\n`);
  return { project, job, root, folder, dir, model };
}

describe("jobCost", () => {
  it("sums the usage of the agents of the job by the Job folder line", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}\nWorktree: /x`), assistant("m1", "claude-opus-5-5", usage)]);
    // 1000 * 5 + 2000 * 25 = 55000 per million
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeCloseTo(0.055, 6);
  });

  it("an unknown model gives null and does not stop the job", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}`), assistant("m1", "claude-mystery-9", usage)]);
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeNull();
    const cfg = parseConfig(baseConfig({ maxCostUsdPerJob: 0.01 }));
    expect(overBudget(cfg.maxCostUsdPerJob, t.job, null)).toBe(false);
    const queued = { ...t.job, state: "queued" as const };
    const a = nextActions([queued], cfg, [], { project: t.project, pluginRoot: "/p", costs: { [t.job.id]: null } });
    expect(a[0]).toMatchObject({ kind: "cli", args: ["start", t.job.id] });
  });

  it("an unreadable transcript line gives null, not an exception", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}`), "{ not json", assistant("m1", "claude-opus-5-5", usage)]);
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeNull();
  });

  it("a repeated message ID is counted once, also across files", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}`), assistant("m1", "claude-opus-5-5", { ...usage, output_tokens: 10 }), assistant("m1", "claude-opus-5-5", usage)]);
    writeFileSync(join(dirname(t.folder), "subagents", "agent-b.jsonl"), [user(`Job folder: ${t.dir}`), assistant("m1", "claude-opus-5-5", usage)].join("\n"));
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeCloseTo(0.055, 6);
  });

  it("ignores transcripts of other jobs and returns null when none match", async () => {
    const t = await setup(() => [user("Job folder: /somewhere/else"), assistant("m1", "claude-opus-5-5", usage)]);
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeNull();
    expect(await jobCost(t.project, t.job, { transcriptRoot: join(t.root, "missing") })).toBeNull();
  });

  it("prices cache writes (5 minute and 1 hour) and reads", () => {
    const c = messageCost("claude-sonnet-5-5-20260101", {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 },
      cache_read_input_tokens: 1e6,
    });
    expect(c).toBeCloseTo(3.75 + 6 + 0.3, 6);
  });
});

describe("budget", () => {
  it("a job over maxCostUsdPerJob gets no action; a granted extra raises the limit", async () => {
    const { project, job } = await makeProject();
    const cfg = parseConfig(baseConfig({ maxCostUsdPerJob: 5 }));
    const env = { project, pluginRoot: "/p", costs: { [job.id]: 6 } };
    const building = { ...job, state: "building" as const };
    expect(nextActions([building], cfg, [], env)).toEqual([expect.objectContaining({ kind: "waiting", jobId: job.id })]);
    expect(nextActions([{ ...building, costExtraUsd: 5 }], cfg, [], env)[0]).not.toMatchObject({ kind: "waiting" });
  });
});

describe("vost next", () => {
  it("records the cost, blocks a job over the limit, and an answer grants one more limit", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}`), assistant("m1", "claude-opus-5-5", usage)]);
    const { updateJob, resolveJob } = await import("../src/job/store.js");
    const { main } = await import("../src/cli.js");
    writeFileSync(join(t.project.vostDir, "config.json"), JSON.stringify(baseConfig({ maxCostUsdPerJob: 0.04 })));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building" }));
    process.env["VOST_TRANSCRIPT_ROOT"] = t.root;
    try {
      const out: string[] = [];
      const ctx = { cwd: t.project.root, out: (s: string) => out.push(s), err: () => undefined };
      expect(await main(["next", "--json"], ctx)).toBe(0);
      const blocked = await resolveJob(t.project, t.job.id);
      expect(blocked).toMatchObject({ state: "blocked", resumeState: "building", costBlocked: true });
      expect(blocked.costUsd).toBeCloseTo(0.055, 6);
      expect(JSON.parse(out.join(""))).toEqual([]);
      const answer = { ...ctx, stdin: async () => "go on" };
      expect(await main(["answer", t.job.id], answer)).toBe(0);
      expect(await resolveJob(t.project, t.job.id)).toMatchObject({ state: "building", costBlocked: false, costExtraUsd: 0.04 });
    } finally {
      delete process.env["VOST_TRANSCRIPT_ROOT"];
    }
  });
});

describe("fix round 1", () => {
  it("a half-written final line is ignored, a bad line in the middle still gives null", async () => {
    const good = (dir: string) => [user(`Job folder: ${dir}`), assistant("m1", "claude-opus-5-5", usage)];
    const t = await setup(() => []);
    writeFileSync(join(t.folder, "agent-a.jsonl"), `${good(t.dir).join("\n")}\n{"type":"assist`);
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeCloseTo(0.055, 6);
    writeFileSync(join(t.folder, "agent-a.jsonl"), `${good(t.dir).join("\n")}\n{"type":"assist\n${assistant("m2", "claude-opus-5-5", usage)}\n`);
    expect(await jobCost(t.project, t.job, { transcriptRoot: t.root })).toBeNull();
  });

  it("an over-budget pr_review job is not blocked and blocked.md is untouched; the block sets costBlocked in one write", async () => {
    const t = await setup((dir) => [user(`Job folder: ${dir}`), assistant("m1", "claude-opus-5-5", usage)]);
    const { updateJob, resolveJob } = await import("../src/job/store.js");
    const { blockJob } = await import("../src/job/blocking.js");
    const { main } = await import("../src/cli.js");
    writeFileSync(join(t.project.vostDir, "config.json"), JSON.stringify(baseConfig({ maxCostUsdPerJob: 0.01 })));
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "pr_review" }));
    process.env["VOST_TRANSCRIPT_ROOT"] = t.root;
    try {
      const ctx = { cwd: t.project.root, out: () => undefined, err: () => undefined };
      expect(await main(["next", "--json"], ctx)).toBe(0);
      const j = await resolveJob(t.project, t.job.id);
      expect(j.state).toBe("pr_review");
      expect(j.costUsd).toBeCloseTo(0.055, 6);
      expect(existsSync(join(t.dir, "blocked.md"))).toBe(false);
      const b = await blockJob(t.project, { ...j, state: "building" }, "r", "q", { costBlocked: true });
      expect(b.state).toBe("pr_review"); // not blockable: nothing changes
    } finally {
      delete process.env["VOST_TRANSCRIPT_ROOT"];
    }
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building" }));
    const b = await blockJob(t.project, await resolveJob(t.project, t.job.id), "r", "q", { costBlocked: true });
    expect(b).toMatchObject({ state: "blocked", costBlocked: true });
  });
});
