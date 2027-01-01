import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";
import { git } from "./base.js";
import { allPassed, runChecks, type CheckResult } from "./checks.js";
import { loadConfig } from "./config.js";
import { refused } from "./errors.js";
import { gitOut } from "./git.js";
import { requireApproved } from "./job/approvals.js";
import { blockJob } from "./job/blocking.js";
import type { Job, Slice } from "./job/schema.js";
import { jobDir, resolveJob, updateJob } from "./job/store.js";
import type { Project } from "./paths.js";
import { ensureWorktree } from "./worktrees.js";

export type GateResult = {
  verdict: "pass" | "fail" | "blocked";
  commit: string;
  parent: string;
  configSha256: string;
  checks: CheckResult[];
  protectedChanges: string[];
};

/** A protected file a gate found changed, bound to the exact content (git blob) it was found with. */
export type ProtectedChange = { path: string; blobSha: string };

/** blobSha recorded for a protected file the slice deleted. */
export const DELETED = "deleted";

export const pendingProtectedFile = (project: Project, jobId: string) => join(jobDir(project, jobId), "pending-protected.json");

/** True while the slice's gate result is a PASS for exactly its current commit, parent and config. */
export function gateValid(slice: Slice, gateSha256: string, legacySha256?: string): boolean {
  const g = slice.gate;
  // a PASS recorded by 1.2.0 carries the hash of the whole config file, so that counts too
  const sameConfig = g !== null && (g.configSha256 === gateSha256 || (legacySha256 !== undefined && g.configSha256 === legacySha256));
  return g !== null && g.verdict === "pass" && g.commit === slice.headCommit && g.parent === slice.parentCommit && sameConfig;
}

async function protectedChanges(worktree: string, parent: string, commit: string, patterns: string[], allowed: Job["allowedProtected"]) {
  const isProtected = picomatch(patterns, { dot: true });
  const diff = await gitOut(worktree, ["diff", "--no-renames", "--name-status", "-z", parent, commit]);
  const fields = (diff ?? "").split("\0").filter(Boolean);
  const pending: ProtectedChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i]!;
    const path = fields[i + 1]!;
    if (!isProtected(path)) continue;
    const blobSha = status.startsWith("D") ? DELETED : ((await gitOut(worktree, ["rev-parse", `${commit}:${path}`])) ?? "");
    if (!allowed.some((a) => a.path === path && a.blobSha === blobSha)) pending.push({ path, blobSha });
  }
  return pending;
}

/**
 * Runs the configured checks in the slice's worktree; a check with `paths` that match none of the files the
 * slice changed is skipped. The config always comes from the main
 * checkout, so a branch cannot weaken its own checks. Logs: slices/<n>/gate-<k>.json and .log.
 */
export async function gate(project: Project, job: Job, n: number): Promise<GateResult> {
  const fresh = await resolveJob(project, job.id);
  await requireApproved(project, fresh, ["building"], `vost gate ${fresh.id} ${n}`);
  const slice = fresh.slices.find((s) => s.n === n);
  if (!slice) throw refused(`job ${fresh.id} has no slice ${n}`);
  if (slice.parentCommit === null) throw refused(`slice ${n} has not been prepared; run vost prepare first`);
  const { config, gateSha256 } = await loadConfig(project);
  const dir = await ensureWorktree(project, fresh, n);

  const dirty = await gitOut(dir, ["status", "--porcelain"]);
  if (dirty) throw refused(`the worktree of slice ${n} has uncommitted changes; commit or discard them first:\n${dirty}`);
  const commit = (await gitOut(dir, ["rev-parse", "HEAD"])) ?? "";
  const ancestor = await git(project, ["merge-base", "--is-ancestor", slice.parentCommit, commit], dir);
  if (ancestor.code !== 0) throw refused(`slice ${n} no longer builds on its parent commit ${slice.parentCommit.slice(0, 10)}`);

  const sliceDir = join(jobDir(project, fresh.id), "slices", String(n));
  const k = (await readdir(sliceDir).catch(() => [] as string[])).filter((f) => /^gate-\d+\.json$/.test(f)).length + 1;
  const logPath = join(sliceDir, `gate-${k}.log`);
  const base = { commit, parent: slice.parentCommit, configSha256: gateSha256 };
  const finish = async (r: GateResult, reason: string | null, question = ""): Promise<GateResult> => {
    await writeFile(join(sliceDir, `gate-${k}.json`), `${JSON.stringify(r, null, 2)}\n`);
    const recorded = r.verdict === "blocked" ? null : { verdict: r.verdict, commit, parent: base.parent, configSha256: gateSha256 };
    // a blocked gate stays at the gate: after /vost:approve or /vost:answer the gate runs again (no new slice-lead run)
    const afterState = r.verdict === "pass" ? ("passed" as const) : r.verdict === "fail" ? ("building" as const) : ("gating" as const);
    await updateJob(project, fresh.id, (j) => ({
      ...j,
      slices: j.slices.map((s) => (s.n === n ? { ...s, headCommit: commit, attempt: r.verdict === "pass" ? 0 : r.verdict === "fail" ? s.attempt + 1 : s.attempt, gateLog: k, state: afterState, gate: recorded } : s)),
    }));
    if (reason !== null) await blockJob(project, fresh, reason, question);
    return r;
  };

  await updateJob(project, fresh.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === n ? { ...s, state: "gating" as const } : s)) }));
  await mkdir(sliceDir, { recursive: true });
  await rm(pendingProtectedFile(project, fresh.id), { force: true });

  const pending = await protectedChanges(dir, slice.parentCommit, commit, config.protectedPaths, fresh.allowedProtected);
  if (pending.length > 0) {
    await writeFile(pendingProtectedFile(project, fresh.id), `${JSON.stringify({ slice: n, commit, changes: pending }, null, 2)}\n`);
    const names = pending.map((p) => p.path);
    return finish(
      { ...base, verdict: "blocked", checks: [], protectedChanges: names },
      `Slice ${n} changes protected files: ${names.join(", ")}.`,
      "Allow these exact changes with /vost:approve, or reject them with /vost:answer and say what to do instead.",
    );
  }

  // a check with `paths` runs only when the slice itself (parent..commit) changed a matching file
  // (when git cannot list them, every check runs)
  const diff = await gitOut(dir, ["diff", "--no-renames", "--name-only", "-z", slice.parentCommit, commit]);
  const changed = diff === null ? null : diff.split("\0").filter(Boolean);
  const checks = await runChecks(config.checks, dir, logPath, changed);
  const environment = checks.filter((c) => c.outcome === "environment");
  if (environment.length > 0) {
    return finish(
      { ...base, verdict: "blocked", checks, protectedChanges: [] },
      `The environment could not run these checks of slice ${n}: ${environment.map((c) => c.name).join(", ")} (command not found, timeout or failed to start). The log is ${logPath}.`,
      "Fix the environment or the check commands, then answer with /vost:answer to run the gate again.",
    );
  }
  const touched = await gitOut(dir, ["diff", "--name-only", "HEAD"]);
  if (touched) {
    const files = touched.split("\n");
    return finish(
      { ...base, verdict: "blocked", checks, protectedChanges: [] },
      `A check modified tracked files in the worktree of slice ${n}: ${files.join(", ")}. The log is ${logPath}.`,
      "Make the checks read-only (or commit the generated files), discard the changes in the worktree, then answer with /vost:answer.",
    );
  }
  const verdict = allPassed(checks) ? "pass" : "fail";
  return finish({ ...base, verdict, checks, protectedChanges: [] }, null);
}
