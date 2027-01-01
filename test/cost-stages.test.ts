import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeCwd, jobCosts, jobRuns, orchestrationCost } from "../src/cost.js";
import { jobDir, readJob } from "../src/job/store.js";
import { refreshCosts } from "../src/commands/next.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { tmpDir } from "./helpers.js";

cleanupAfterEach();

const usage = { input_tokens: 1000, output_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const asst = (id: string, model: string, ts?: string, content: unknown[] = []) =>
  JSON.stringify({ type: "assistant", ...(ts ? { timestamp: ts } : {}), message: { id, model, role: "assistant", usage, content } });
const usr = (text: string, ts?: string) => JSON.stringify({ type: "user", ...(ts ? { timestamp: ts } : {}), message: { role: "user", content: text } });
const head = (dir: string, stage: string | null, attempt: number | null) =>
  [`Job folder: ${dir}`, "Worktree: /w", "Branch: b", "Slice: s", ...(stage ? [`Stage: ${stage}`] : []), ...(attempt ? [`Attempt: ${attempt}`] : []), ""].join("\n");

async function setup() {
  const { project, job } = await makeProject();
  const root = tmpDir("vost-st-");
  const session = join(root, encodeCwd(project.root), "sess");
  const folder = join(session, "subagents");
  mkdirSync(folder, { recursive: true });
  const dir = jobDir(project, job.id);
  const put = (name: string, lines: string[], meta?: string) => {
    writeFileSync(join(folder, `agent-${name}.jsonl`), `${lines.join("\n")}\n`);
    if (meta) writeFileSync(join(folder, `agent-${name}.meta.json`), JSON.stringify({ agentType: meta }));
  };
  return { project, job, root, folder, session, dir, put };
}
const T0 = "2027-01-01T10:00:00.000Z";
const T1 = "2027-01-01T10:01:30.000Z";

describe("jobRuns", () => {
  it("stage costs sum to the total, equal jobCosts; meta fallback, attempt, duration", async () => {
    const t = await setup();
    t.put("a", [usr(head(t.dir, "slice-lead", 1), T0), asst("a1", "claude-opus-5-5", T1)]);
    t.put("b", [usr(head(t.dir, "implementation", 2), T0), asst("b1", "claude-opus-5-5", T1)]);
    t.put("c", [usr(head(t.dir, null, null), T0), asst("c1", "claude-sonnet-5-5", T1)], "vost:implementer");
    t.put("d", [usr(head(t.dir, "task-review", 1), T0), asst("d1", "claude-opus-5-5", T1)]);
    t.put("e", [usr(head(t.dir, "final-review", 1), T0), asst("e1", "claude-opus-5-5", T1)]);
    t.put("f", [usr(head(t.dir, "final-review", 1), T0), asst("f1", "claude-opus-5-5", T1)]);
    const sliceDir = join(t.dir, "slices", "1");
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(sliceDir, "gate-1.json"), JSON.stringify({ checks: [{ seconds: 1.5 }, { seconds: 2 }] }));
    const o = { transcriptRoot: t.root };
    const jc = (await jobRuns(t.project, [t.job], o)).get(t.job.id)!;
    const sum = jc.stages.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    expect(jc.total).not.toBeNull();
    expect(Math.abs(sum - jc.total!)).toBeLessThan(1e-6);
    expect((await jobCosts(t.project, [t.job], o)).get(t.job.id)).toBe(jc.total);
    const row = (s: string) => jc.stages.find((r) => r.stage === s)!;
    expect(row("implementation")).toMatchObject({ runs: 2, durationSec: 180 });
    expect(row("implementation").models.sort()).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(row("final-review").runs).toBe(2);
    expect(row("gate")).toMatchObject({ durationSec: 3.5, costUsd: null });
    expect(row("design")).toMatchObject({ runs: 0, costUsd: null });
    expect(row("plan")).toMatchObject({ runs: 0, costUsd: null });
    expect(jc.runs.find((r) => r.agent === "vost:implementer")).toMatchObject({ stage: "implementation", attempt: 1 });
    expect(jc.runs.find((r) => r.stage === "implementation" && r.attempt === 2)).toBeTruthy();
    expect(jc.runs[0]).toMatchObject({ startedAt: T0, endedAt: T1, tokens: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 } });
  });

  it("an unpriced transcript makes total null but known stages keep their cost", async () => {
    const t = await setup();
    t.put("a", [usr(head(t.dir, "implementation", 1), T0), asst("a1", "claude-opus-5-5", T1)]);
    t.put("b", [usr(head(t.dir, "task-review", 1), T0), asst("b1", "claude-mystery-9", T1)]);
    const jc = (await jobRuns(t.project, [t.job], { transcriptRoot: t.root })).get(t.job.id)!;
    expect(jc.total).toBeNull();
    expect(jc.stages.find((r) => r.stage === "implementation")!.costUsd).toBeCloseTo(0.055, 6);
    expect(jc.stages.find((r) => r.stage === "task-review")!.costUsd).toBeNull();
  });

  it("a half-written last line and rows without timestamps do not throw; duration is null", async () => {
    const t = await setup();
    t.put("a", [usr(head(t.dir, "implementation", 1)), asst("a1", "claude-opus-5-5")]);
    writeFileSync(join(t.folder, "agent-b.jsonl"), `${[usr(head(t.dir, "task-review", 1), T0), asst("b1", "claude-opus-5-5", T1)].join("\n")}\n{"type":"assist`);
    const jc = (await jobRuns(t.project, [t.job], { transcriptRoot: t.root })).get(t.job.id)!;
    const imp = jc.stages.find((r) => r.stage === "implementation")!;
    expect(imp.durationSec).toBeNull();
    expect(imp.costUsd).toBeCloseTo(0.055, 6);
    expect(jc.stages.find((r) => r.stage === "task-review")!.durationSec).toBe(90);
    expect(jc.runs.find((r) => r.stage === "implementation")).toMatchObject({ startedAt: null, endedAt: null });
  });
});

describe("orchestrationCost", () => {
  it.each([
    ["the quoted plugin binary the run skill uses", '"/Users/me/.claude/plugins/vost/bin/vost" runner-start 1234-abcd'],
    ["the plain form", "cd x && vost runner-start --x"],
  ])("counts only the messages from vost runner-start on (%s)", async (_label, command) => {
    const t = await setup();
    const bash = [{ type: "tool_use", name: "Bash", input: { command } }];
    writeFileSync(
      `${t.session}.jsonl`,
      [usr("design this", T0), asst("d1", "claude-opus-5-5", T0), asst("s1", "claude-opus-5-5", T0, bash), asst("o1", "claude-opus-5-5", T1), asst("o2", "claude-opus-5-5", T1)].join("\n") + "\n",
    );
    t.put("a", [usr(head(t.dir, "implementation", 1), T0), asst("x1", "claude-opus-5-5", T1)]);
    const r = await orchestrationCost(t.project, { transcriptRoot: t.root });
    expect(r.runs).toBe(1);
    expect(r.tokens).toMatchObject({ input: 3000, output: 6000 });
    expect(r.costUsd).toBeCloseTo(0.165, 6);
    expect((await orchestrationCost(t.project, { transcriptRoot: join(t.root, "none") })).costUsd).toBeNull();
  });
});

describe("refreshCosts", () => {
  it("writes runs only when they changed", async () => {
    const t = await setup();
    t.put("a", [usr(head(t.dir, "implementation", 1), T0), asst("a1", "claude-opus-5-5", T1)]);
    process.env["VOST_TRANSCRIPT_ROOT"] = t.root;
    try {
      const j = await readJob(t.project, t.job.id);
      await refreshCosts(t.project, [j], null);
      const first = await readJob(t.project, t.job.id);
      expect(first.runs).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 10));
      await refreshCosts(t.project, [first], null);
      expect((await readJob(t.project, t.job.id)).updatedAt).toBe(first.updatedAt);
    } finally {
      delete process.env["VOST_TRANSCRIPT_ROOT"];
    }
  });
});
