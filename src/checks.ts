import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Check } from "./config.js";
import { run } from "./exec.js";

export type CheckResult = {
  name: string;
  outcome: "pass" | "fail" | "environment";
  code: number | null;
  seconds: number;
};

/**
 * Runs the configured checks one after another in `cwd` and appends their output to `logPath`.
 * Every check runs, so the implementer sees all failures at once. Each command is a shell
 * string from the user's config, started in its own process group; a timeout kills the group.
 * Exit codes 126 and 127, timeouts, signals and spawn errors are environment problems.
 */
export async function runChecks(checks: Check[], cwd: string, logPath: string): Promise<CheckResult[]> {
  await mkdir(dirname(logPath), { recursive: true });
  await writeFile(logPath, "");
  const results: CheckResult[] = [];
  for (const check of checks) {
    const started = Date.now();
    const r = await run("/bin/sh", ["-c", check.run], { cwd, timeoutMs: check.timeoutSec * 1000 });
    const seconds = Math.round(((Date.now() - started) / 1000) * 10) / 10;
    const environment = r.spawnError !== undefined || r.timedOut || r.code === null || r.code === 126 || r.code === 127;
    const outcome: CheckResult["outcome"] = environment ? "environment" : r.code === 0 ? "pass" : "fail";
    const note = r.spawnError ? `spawn error: ${r.spawnError}` : r.timedOut ? `timed out after ${check.timeoutSec}s` : `exit ${r.code}`;
    await appendFile(
      logPath,
      `=== ${check.name}: ${check.run}\n${r.stdout}${r.stderr}=== ${check.name}: ${outcome} (${note}, ${seconds}s)\n\n`,
    );
    results.push({ name: check.name, outcome, code: r.code, seconds });
  }
  return results;
}
