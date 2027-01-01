import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { baseCommit, git, runSetup } from "./base.js";
import { runChecks } from "./checks.js";
import { loadConfig } from "./config.js";
import type { GateResult } from "./gate.js";
import { blockJob } from "./job/blocking.js";
import type { Job } from "./job/schema.js";
import { withLock } from "./lock.js";
import { jobDir, writeFileAtomic } from "./job/store.js";
import type { Project } from "./paths.js";

type Cached = { baseCommit: string; configSha256: string; result: GateResult };

const cacheFile = (project: Project) => join(project.vostDir, "baseline.json");

async function readCache(project: Project): Promise<Cached | null> {
  try {
    return JSON.parse(await readFile(cacheFile(project), "utf8")) as Cached;
  } catch {
    return null;
  }
}

/**
 * Runs the checks on the job's base branch in a throwaway worktree. Cached in .vost/baseline.json by
 * base commit and config hash. A baseline that is not green blocks the job.
 */
export async function baseline(project: Project, job: Job): Promise<GateResult> {
  const { config, gateSha256 } = await loadConfig(project);
  const commit = await baseCommit(project, config.remote, job.base);

  const logPath = join(jobDir(project, job.id), "baseline.log");
  await mkdir(project.vostDir, { recursive: true });
  // One baseline computation at a time per project: a concurrent caller waits and reuses the cached pass.
  const result = await withLock(join(project.vostDir, "baseline.lock"), async (): Promise<GateResult> => {
    const cached = await readCache(project);
    if (cached && cached.baseCommit === commit && cached.configSha256 === gateSha256) return cached.result;
    // A unique folder per job, so a leftover of another job is never touched.
    const dir = resolve(project.root, "..", `.worktrees-${project.name}`, `.baseline-${job.id}`);
    await git(project, ["worktree", "prune"]);
    await git(project, ["worktree", "remove", "--force", dir]);
    await mkdir(resolve(dir, ".."), { recursive: true });
    const add = await git(project, ["worktree", "add", "--detach", dir, commit]);
    const base: Omit<GateResult, "verdict" | "checks"> = { commit, parent: commit, configSha256: gateSha256, protectedChanges: [] };
    let r: GateResult;
    if (add.code !== 0) {
      r = { ...base, verdict: "blocked", checks: [] };
    } else {
      try {
        const failed = await runSetup(config.setup, dir, logPath);
        if (failed) r = { ...base, verdict: "blocked", checks: [] };
        else {
          const checks = await runChecks(config.checks, dir, logPath);
          const verdict = checks.some((c) => c.outcome === "environment") ? "blocked" : checks.every((c) => c.outcome === "pass") ? "pass" : "fail";
          r = { ...base, verdict, checks };
        }
      } finally {
        await git(project, ["worktree", "remove", "--force", dir]);
      }
    }
    // Only a pass is cached: a red baseline is recomputed on retry.
    if (r.verdict === "pass") {
      await writeFileAtomic(cacheFile(project), `${JSON.stringify({ baseCommit: commit, configSha256: gateSha256, result: r }, null, 2)}\n`);
    }
    return r;
  }, { timeoutMs: 3_600_000 });

  if (result.verdict !== "pass") {
    const bad = result.checks.filter((c) => c.outcome !== "pass").map((c) => `${c.name} (${c.outcome})`);
    await blockJob(
      project,
      job,
      `The baseline checks on ${job.base} (${commit.slice(0, 10)}) are not green${bad.length ? `: ${bad.join(", ")}` : " (the environment could not run them)"}. The log is ${logPath}.`,
      "Fix the base branch or the checks, then answer with /vost:answer to run the baseline again.",
    );
  }
  return result;
}
