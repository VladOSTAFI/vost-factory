import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runChecks } from "../src/checks.js";
import { isPidAlive } from "../src/lock.js";
import { tmpDir } from "./helpers.js";

const check = (name: string, run: string, timeoutSec = 10) => ({ name, run, timeoutSec });

describe("runChecks", () => {
  it("a timeout kills the whole process group, including a background child", async () => {
    const dir = tmpDir();
    const results = await runChecks([check("hang", "sleep 60 & echo $! > child.pid; sleep 60", 1)], dir, join(dir, "log"));
    expect(results[0]).toMatchObject({ name: "hang", outcome: "environment", code: null });
    const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    for (let i = 0; i < 20 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(isPidAlive(pid)).toBe(false);
  }, 20_000);

  it("exit 127 is environment, exit 1 is fail", async () => {
    const dir = tmpDir();
    const r = await runChecks(
      [check("missing", "definitely-not-a-command-xyz"), check("red", "exit 1"), check("noexec", "./nope.sh"), check("green", "true")],
      dir,
      join(dir, "log"),
    );
    expect(r.map((c) => c.outcome)).toEqual(["environment", "fail", "environment", "pass"]);
    expect(r[0]!.code).toBe(127);
    expect(r[1]!.code).toBe(1);
  });

  it("later checks run after an earlier failure", async () => {
    const dir = tmpDir();
    const log = join(dir, "log");
    const r = await runChecks([check("a", "echo first-out; exit 1"), check("b", "echo second-out")], dir, log);
    expect(r.map((c) => c.outcome)).toEqual(["fail", "pass"]);
    const text = readFileSync(log, "utf8");
    expect(text).toContain("first-out");
    expect(text).toContain("second-out");
  });
});
