import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkApplies, runChecks } from "../src/checks.js";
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

  it("runs a check in its cwd, and a missing cwd is an environment problem", async () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "apps", "web"), { recursive: true });
    const r = await runChecks(
      [
        { ...check("here", 'test "$(basename "$PWD")" = web'), cwd: "apps/web" },
        { ...check("gone", "true"), cwd: "apps/missing" },
      ],
      dir,
      join(dir, "log"),
    );
    expect(r.map((c) => c.outcome)).toEqual(["pass", "environment"]);
  });

  it("skips a check whose paths match no changed file; null runs everything", async () => {
    const dir = tmpDir();
    const web = { ...check("web", "true"), paths: ["apps/web/**", "package.json"] };
    const all = check("all", "true");
    const r = await runChecks([web, all], dir, join(dir, "log"), ["apps/api/main.py"]);
    expect(r.map((c) => c.outcome)).toEqual(["skipped", "pass"]);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("web: skipped");
    expect(checkApplies(web, ["package.json"])).toBe(true);
    expect(checkApplies(web, ["apps/web/.env.example"])).toBe(true);
    expect(checkApplies(web, null)).toBe(true);
    expect(checkApplies(web, [])).toBe(false);
  });
});
