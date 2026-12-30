import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initStack, StackError, viewStack } from "../src/stack.js";
import { cleanupAfterEach, makeProject } from "./factory.js";
import { FAKE_GH, fakeGh } from "./fakegh.js";
import { tmpDir } from "./helpers.js";

cleanupAfterEach();

const view = (branches: string[]) => ({ match: "stack view", stdout: JSON.stringify({ trunk: { name: "main" }, branches: branches.map((name) => ({ name })) }) });

describe("gh stack adapter", () => {
  it("viewStack parses the branches bottom first", async () => {
    fakeGh([view(["a", "b"])]);
    const dir = tmpDir();
    expect(await viewStack(dir, { gh: FAKE_GH })).toEqual({ base: "main", branches: ["a", "b"] });
  });

  it("a stack with the wrong order is reported, not silently accepted", async () => {
    const t = await makeProject();
    fakeGh([view(["feature/s2", "feature/s1"])]);
    const err = await initStack(t.project, t.job, { gh: FAKE_GH }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StackError);
    expect((err as StackError).reason).toBe("wrong-order");
    expect((err as StackError).message).toContain("feature/s2, feature/s1");
  });

  it("does nothing when the stack already matches, and creates it when there is none", async () => {
    const t = await makeProject();
    const f = fakeGh([view(["feature/s1", "feature/s2"])]);
    await initStack(t.project, t.job, { gh: FAKE_GH });
    expect(f.calls().map((c) => c.args[1])).toEqual(["view"]);

    const g = fakeGh();
    await initStack(t.project, t.job, { gh: FAKE_GH });
    expect(g.calls().map((c) => c.args.join(" "))).toEqual(["stack view --json", "stack init --base main feature/s1 feature/s2"]);
    await initStack(t.project, t.job, { gh: FAKE_GH });
    expect(g.calls().map((c) => c.args[1])).toEqual(["view", "init", "view"]);
  });

  it("exit code 9 blocks the job with instructions to enable stacked PRs", async () => {
    const t = await makeProject();
    fakeGh([{ match: "stack view", code: 2, stderr: "not in a stack" }, { match: "stack init", code: 9, stderr: "stacked PRs are not enabled" }]);
    await expect(initStack(t.project, t.job, { gh: FAKE_GH })).rejects.toMatchObject({ exitCode: 4 });
    const job = await t.reload();
    expect(job.state).toBe("blocked");
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "blocked.md"), "utf8")).toMatch(/enable stacked pull requests/);
  });

  it("exit code 8 is retried after a pause, at most three times", async () => {
    const t = await makeProject();
    const pauses: number[] = [];
    const sleep = async (ms: number) => void pauses.push(ms);
    const f = fakeGh([{ match: "stack view", code: 8, times: 2, stderr: "locked" }, view(["feature/s1", "feature/s2"])]);
    await initStack(t.project, t.job, { gh: FAKE_GH, sleep, pauseMs: 7 });
    expect(f.calls()).toHaveLength(3);
    expect(pauses).toEqual([7, 7]);

    pauses.length = 0;
    const g = fakeGh([{ match: "stack view", code: 8, stderr: "locked" }]);
    const err = await initStack(t.project, t.job, { gh: FAKE_GH, sleep, pauseMs: 7 }).catch((e: unknown) => e);
    expect((err as StackError).reason).toBe("locked");
    expect(g.calls()).toHaveLength(4);
    expect(pauses).toHaveLength(3);
  });
});
