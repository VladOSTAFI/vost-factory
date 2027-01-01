import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { briefPath, missingBriefs, sliceTasks, writeBriefs } from "../src/briefs.js";
import { main } from "../src/cli.js";
import { jobDir } from "../src/job/store.js";
import { parseConfig } from "../src/config.js";
import { baseConfig, approveDocs, cleanupAfterEach, makeProject } from "./factory.js";
import { STACK_PLAN } from "./fixtures.js";

cleanupAfterEach();

async function project(config = baseConfig()) {
  const p = await makeProject(config);
  writeFileSync(join(jobDir(p.project, p.job.id), "plan.md"), STACK_PLAN);
  await approveDocs(p.project, p.job.id);
  return p;
}
const prepare = (p: Awaited<ReturnType<typeof project>>, n = 1) => main(["prepare", p.job.id, String(n)], { cwd: p.repo, out: () => {}, err: () => {} });

describe("task briefs", () => {
  it("vost prepare writes one brief per task with its own text only", async () => {
    const p = await project();
    expect(await prepare(p)).toBe(0);
    const job = await p.reload();
    const b1 = readFileSync(briefPath(p.project, job, 1, 1), "utf8");
    expect(existsSync(briefPath(p.project, job, 1, 2))).toBe(true);
    expect(existsSync(briefPath(p.project, job, 1, 3))).toBe(false);
    expect(b1).toContain("### Task 1: Serializer");
    expect(b1).not.toContain("### Task 2");
    expect(b1).toContain("Task: 1 of slice 1");
    expect(b1).toContain("Task review: always");
    expect(b1).toContain(`Report: ${join(jobDir(p.project, job.id), "slices", "1", "task-1-report.md")}`);
    expect(b1).toMatch(/^Review: .*task-1-review\.md$/m);
    expect(b1).not.toContain("Stage:");
    expect(b1).toContain("write the report only to the path above, never in the worktree");
  });

  it("lists dependencies, and has no Review line when task review is never", async () => {
    const p = await project(baseConfig({ taskReview: "never" }));
    await prepare(p);
    const job = await p.reload();
    expect(readFileSync(briefPath(p.project, job, 1, 1), "utf8")).not.toContain("Review:");
    expect(readFileSync(briefPath(p.project, job, 1, 1), "utf8")).toContain("Task review: never");
  });

  it("names the tasks a task depends on", async () => {
    const p = await project();
    const [file] = await writeBriefs(p.project, await p.reload(), 2, parseConfig(baseConfig()));
    expect(readFileSync(file!, "utf8")).toContain("Depends on: Task 1: Serializer");
  });

  it("prepare on a prepared slice rewrites a deleted brief", async () => {
    const p = await project();
    await prepare(p);
    const job = await p.reload();
    rmSync(briefPath(p.project, job, 1, 2));
    expect(await missingBriefs(p.project, job, 1)).toBe(true);
    expect(await prepare(p)).toBe(0);
    expect(existsSync(briefPath(p.project, job, 1, 2))).toBe(true);
    expect(await missingBriefs(p.project, await p.reload(), 1)).toBe(false);
  });

  it("vost next hands the slice-lead the brief path of every task of the slice", async () => {
    const p = await project();
    await prepare(p);
    const job = await p.reload();
    expect(await sliceTasks(p.project, job, 1)).toEqual([1, 2]);
    const out: string[] = [];
    expect(await main(["next", "--json"], { cwd: p.repo, out: (s) => void out.push(s), err: () => {} })).toBe(0);
    const [lead] = JSON.parse(out.join("")) as { key: string; prompt: string }[];
    expect(lead!.key).toBe(`lead:${job.id}:1`);
    const lines = lead!.prompt.split("\n");
    const i = lines.indexOf("Briefs:");
    expect(lines.slice(i + 1, i + 3)).toEqual([`- ${briefPath(p.project, job, 1, 1)}`, `- ${briefPath(p.project, job, 1, 2)}`]);
  });
});
