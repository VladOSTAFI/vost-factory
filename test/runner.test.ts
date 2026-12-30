import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { readRunnerLock, runnerLockPath } from "../src/lock.js";
import type { ProcessTable } from "../src/procs.js";
import { acquireRunner, releaseRunner } from "../src/runner.js";
import { cleanupAfterEach, makeProject } from "./factory.js";

cleanupAfterEach();

/** A process table where the claude ancestor is `pid` with `start`; `alive` maps pid to start time. */
function table(pid: number, start: string, alive: Record<number, string> = {}): ProcessTable {
  return { claudeAncestor: async () => ({ pid, start }), startTime: async (p) => alive[p] ?? null };
}

describe("runner lock", () => {
  it("a second session is refused and told the holder and start time", async () => {
    const { project } = await makeProject();
    const first = await acquireRunner(project, "S1", { procs: table(process.pid, "T0"), now: () => new Date("2026-12-30T10:00:00Z") });
    expect(first).toMatchObject({ pid: process.pid, sessionId: "S1", startedAt: "2026-12-30T10:00:00.000Z", processStart: "T0" });
    const procs = table(process.pid, "T0", { [process.pid]: "T0" });
    await expect(acquireRunner(project, "S2", { procs })).rejects.toThrow(/S1.*process \d+.*2026-12-30T10:00:00/);
  });

  it("the same session can acquire it again and keeps its start time", async () => {
    const { project } = await makeProject();
    const a = await acquireRunner(project, "S1", { procs: table(process.pid, "T0"), now: () => new Date("2026-12-30T10:00:00Z") });
    const b = await acquireRunner(project, "S1", { procs: table(process.pid, "T0"), now: () => new Date("2027-01-01T00:00:00Z") });
    expect(b.startedAt).toBe(a.startedAt);
  });

  it("a lock whose process is gone is replaced, also when its pid was reused", async () => {
    const { project } = await makeProject();
    writeFileSync(runnerLockPath(project), JSON.stringify({ pid: 2147483646, sessionId: "OLD", startedAt: "t", processStart: "T0" }));
    expect((await acquireRunner(project, "S2", { procs: table(process.pid, "T9") })).sessionId).toBe("S2");
    // pid alive, but another process started at another time: not the holder
    writeFileSync(runnerLockPath(project), JSON.stringify({ pid: process.pid, sessionId: "OLD", startedAt: "t", processStart: "T0" }));
    const reused = table(process.pid, "T9", { [process.pid]: "T-other" });
    expect((await acquireRunner(project, "S3", { procs: reused })).sessionId).toBe("S3");
    expect(await readRunnerLock(project, table(process.pid, "T9", { [process.pid]: "T9" }))).toMatchObject({ sessionId: "S3" });
  });

  it("readRunnerLock ignores a lock whose start time differs", async () => {
    const { project } = await makeProject();
    writeFileSync(runnerLockPath(project), JSON.stringify({ pid: process.pid, sessionId: "S", startedAt: "t", processStart: "A" }));
    expect(await readRunnerLock(project, table(1, "x", { [process.pid]: "B" }))).toBeNull();
    expect(await readRunnerLock(project, table(1, "x", { [process.pid]: "A" }))).toMatchObject({ sessionId: "S" });
  });

  it("a live pid whose start time cannot be read still counts as the holder", async () => {
    const { project } = await makeProject();
    writeFileSync(runnerLockPath(project), JSON.stringify({ pid: process.pid, sessionId: "S", startedAt: "t", processStart: "A" }));
    expect(await readRunnerLock(project, table(1, "x", {}))).toMatchObject({ sessionId: "S" });
  });

  it("refuses without a claude ancestor unless forced", async () => {
    const { project } = await makeProject();
    const none: ProcessTable = { claudeAncestor: async () => null, startTime: async () => "T" };
    await expect(acquireRunner(project, "S1", { procs: none })).rejects.toThrow(/--force/);
    expect((await acquireRunner(project, "S1", { procs: none, force: true })).pid).toBe(process.ppid);
  });

  it("rejects a session id that is not a plain token", async () => {
    const { project } = await makeProject();
    await expect(acquireRunner(project, "a b; rm", { procs: table(1, "t") })).rejects.toThrow(/invalid session id/);
  });

  it("release removes only the caller's lock", async () => {
    const { project } = await makeProject();
    const procs = table(process.pid, "T0", { [process.pid]: "T0" });
    await acquireRunner(project, "S1", { procs });
    await expect(releaseRunner(project, "S2", { procs })).rejects.toThrow(/belongs to session S1/);
    expect(await releaseRunner(project, "S1", { procs })).toBe(true);
    expect(existsSync(runnerLockPath(project))).toBe(false);
    expect(await releaseRunner(project, "S1", { procs })).toBe(false);
  });

  it("vost runner-start and runner-stop work through the CLI with --force", async () => {
    const { repo, project } = await makeProject();
    // under vitest there is no claude ancestor, so --force records the parent process
    const out: string[] = [];
    const ctx = { cwd: repo, out: (s: string) => out.push(s), err: () => {} };
    expect(await main(["runner-start", "S1", "--force", "--json"], ctx)).toBe(0);
    expect(JSON.parse(readFileSync(runnerLockPath(project), "utf8"))).toMatchObject({ sessionId: "S1" });
    expect(await main(["runner-stop", "S1"], ctx)).toBe(0);
    expect(existsSync(runnerLockPath(project))).toBe(false);
  });
});
