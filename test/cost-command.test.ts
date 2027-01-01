import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { encodeCwd } from "../src/cost.js";
import { jobDir, resolveJob, updateJob } from "../src/job/store.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { tmpDir } from "./helpers.js";

cleanupAfterEach();
afterEach(() => {
  delete process.env["VOST_TRANSCRIPT_ROOT"];
});

const usage = { input_tokens: 1000, output_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const T0 = "2027-01-01T10:00:00.000Z";
const T1 = "2027-01-01T10:01:30.000Z";

async function setup() {
  const { project, job } = await makeProject();
  const root = tmpDir("vost-cc-");
  const folder = join(root, encodeCwd(project.root), "sess", "subagents");
  mkdirSync(folder, { recursive: true });
  const dir = jobDir(project, job.id);
  const lines = [
    JSON.stringify({ type: "user", timestamp: T0, message: { role: "user", content: `Job folder: ${dir}\nStage: implementation\nAttempt: 1\n` } }),
    JSON.stringify({ type: "assistant", timestamp: T1, message: { id: "m1", model: "claude-opus-5-5", usage, content: [] } }),
  ];
  writeFileSync(join(folder, "agent-a.jsonl"), `${lines.join("\n")}\n`);
  process.env["VOST_TRANSCRIPT_ROOT"] = root;
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { cwd: project.root, out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  return { project, job, ctx, out, err };
}

describe("vost cost", () => {
  it("--json has jobs with stages and runs, the orchestration, the notes; a done job is included and saved", async () => {
    const t = await setup();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "done" }));
    expect(await main(["cost", "--json"], t.ctx)).toBe(0);
    const r = JSON.parse(t.out.join(""));
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0].id).toBe(t.job.id);
    expect(r.jobs[0].total).toBeCloseTo(0.055, 6);
    const impl = r.jobs[0].stages.find((s: { stage: string }) => s.stage === "implementation");
    expect(impl).toMatchObject({ runs: 1, durationSec: 90, models: ["claude-opus-5-5"] });
    expect(r.jobs[0].runs).toHaveLength(1);
    expect(r.orchestration).toMatchObject({ costUsd: null, runs: 0 });
    expect(r.notes).toEqual(["n/a: runs in your session", "durations overlap; cost and tokens add up"]);
    const saved = await resolveJob(t.project, t.job.id);
    expect(saved.runs).toHaveLength(1);
    expect(saved.costUsd).toBeCloseTo(0.055, 6);
  });

  it("text output has the table, the notes and the orchestration line; one id works; missing data exits 0", async () => {
    const t = await setup();
    expect(await main(["cost", t.job.id], t.ctx)).toBe(0);
    const text = t.out.join("");
    expect(text).toContain("implementation");
    expect(text).toContain("n/a: runs in your session");
    expect(text).toContain("durations overlap; cost and tokens add up");
    expect(text).toContain("orchestration");
    process.env["VOST_TRANSCRIPT_ROOT"] = tmpDir("vost-cc-empty-");
    t.out.length = 0;
    expect(await main(["cost", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.out.join("")).jobs[0].total).toBeNull();
  });

  it("status <id> --json has stages from saved runs and the notes; text has the breakdown", async () => {
    const t = await setup();
    await main(["cost"], t.ctx);
    t.out.length = 0;
    expect(await main(["status", t.job.id, "--json"], t.ctx)).toBe(0);
    const s = JSON.parse(t.out.join(""));
    expect(s.runs).toHaveLength(1);
    expect(s.stages.map((r: { stage: string }) => r.stage)).toEqual(expect.arrayContaining(["design", "plan", "implementation", "gate"]));
    expect(s.notes).toHaveLength(2);
    t.out.length = 0;
    await main(["status", t.job.id], t.ctx);
    expect(t.out.join("")).toContain("durations overlap; cost and tokens add up");
  });

  it("rejects extra arguments", async () => {
    const t = await setup();
    expect(await main(["cost", "a", "b"], t.ctx)).toBe(2);
  });
});
