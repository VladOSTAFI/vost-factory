import { existsSync, statSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import picomatch from "picomatch";
import type { Check } from "./config.js";
import { run } from "./exec.js";

export type CheckResult = {
  name: string;
  outcome: "pass" | "fail" | "environment" | "skipped";
  code: number | null;
  seconds: number;
};

/** True when the check must run for these changed files: it has no `paths`, or one changed file matches them. */
export function checkApplies(check: Check, changed: string[] | null): boolean {
  if (!check.paths || changed === null) return true;
  const match = picomatch(check.paths, { dot: true });
  return changed.some((f) => match(f));
}

/**
 * Runs the configured checks one after another and appends their output to `logPath`. Each check
 * starts in `root` joined with its `cwd`. With `changed` (the files the slice changed, relative to
 * `root`), a check whose `paths` match none of them is skipped; `null` runs every check.
 * Every check runs, so the implementer sees all failures at once. Each command is a shell
 * string from the user's config, started in its own process group; a timeout kills the group.
 * Exit codes 126 and 127, timeouts, signals, spawn errors and a missing `cwd` are environment problems.
 */
export async function runChecks(checks: Check[], root: string, logPath: string, changed: string[] | null = null): Promise<CheckResult[]> {
  await mkdir(dirname(logPath), { recursive: true });
  await writeFile(logPath, "");
  const results: CheckResult[] = [];
  for (const check of checks) {
    const where = check.cwd ? ` (in ${check.cwd})` : "";
    if (!checkApplies(check, changed)) {
      await appendFile(logPath, `=== ${check.name}: skipped, the slice changed no file matching ${check.paths!.join(", ")}\n\n`);
      results.push({ name: check.name, outcome: "skipped", code: null, seconds: 0 });
      continue;
    }
    const cwd = check.cwd ? join(root, check.cwd) : root;
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      await appendFile(logPath, `=== ${check.name}: ${check.run}${where}\n=== ${check.name}: environment (directory ${check.cwd} does not exist)\n\n`);
      results.push({ name: check.name, outcome: "environment", code: null, seconds: 0 });
      continue;
    }
    const started = Date.now();
    const r = await run("/bin/sh", ["-c", check.run], { cwd, timeoutMs: check.timeoutSec * 1000 });
    const seconds = Math.round(((Date.now() - started) / 1000) * 10) / 10;
    const environment = r.spawnError !== undefined || r.timedOut || r.code === null || r.code === 126 || r.code === 127;
    const outcome: CheckResult["outcome"] = environment ? "environment" : r.code === 0 ? "pass" : "fail";
    const note = r.spawnError ? `spawn error: ${r.spawnError}` : r.timedOut ? `timed out after ${check.timeoutSec}s` : `exit ${r.code}`;
    await appendFile(
      logPath,
      `=== ${check.name}: ${check.run}${where}\n${r.stdout}${r.stderr}=== ${check.name}: ${outcome} (${note}, ${seconds}s)\n\n`,
    );
    results.push({ name: check.name, outcome, code: r.code, seconds });
  }
  return results;
}

/** True when every check passed or was skipped. */
export const allPassed = (results: CheckResult[]) => results.every((c) => c.outcome === "pass" || c.outcome === "skipped");
