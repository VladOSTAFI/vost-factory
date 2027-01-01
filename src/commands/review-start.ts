import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { loadConfig, type Config } from "../config.js";
import { refused, usageError } from "../errors.js";
import { blockJob } from "../job/blocking.js";
import { gateValid } from "../gate.js";
import type { Job } from "../job/schema.js";
import { jobSettings } from "../settings.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject, type Project } from "../paths.js";
import { needsRestack } from "../restack.js";
import { BUILTIN_RULES, chooseReviewers, fixDiff, keepReviewers, matchRules, stackChangedLines, stackDiff } from "../reviewRules.js";
import { openSlices, readReview, reviewRound, reviewsDir } from "../reviews.js";
import { describeDirt, dirtyEntries } from "../worktreeClean.js";

/** building -> reviewing, only when no fix is pending, the stack is consistent and every slice has a valid gate PASS. */
export async function startReview(project: Project, found: Job): Promise<Job> {
  const job = await resolveJob(project, found.id);
  if (job.state !== "building") throw refused(`job ${job.id} is in state ${job.state}, not building`);
  const { config, sha256, gateSha256 } = await loadConfig(project);
  const stale = job.slices.filter((s) => s.state !== "merged").filter((s) => s.state !== "passed" || !gateValid(s, gateSha256, sha256)).map((s) => s.n);
  if (stale.length > 0) throw refused(`no review starts while slice(s) ${stale.join(", ")} have no valid gate PASS for their current commit (stale or not gated)`);
  if (job.pendingFixes.length > 0) throw refused(`slice(s) ${job.pendingFixes.join(", ")} still have review findings to fix`);
  const lower = needsRestack(job);
  if (lower !== null) throw refused(`slices above slice ${lower} must be restacked first`);
  // before the review, so files a check left behind are never blamed on a reviewer
  const dirt = await dirtyEntries(project, job);
  if (dirt.length > 0) {
    return blockJob(
      project,
      job,
      `The worktrees are not clean, so the final review does not start:\n\n${describeDirt(dirt)}`,
      "These files were left before the review, by a check or by hand: remove or gitignore them, then answer with `/vost:answer`.",
    );
  }
  const diff = await stackDiff(project, job);
  // within one cycle the set never shrinks: last round's reviewers stay (before the fast exit and the carry split)
  let reviewers: Chosen = keepReviewers(chooseReviewers(job, diff, config), job.reviewers, reviewRound(job)).map((r) => ({ ...r, carried: false, incremental: null }));
  let fastPathExit = job.fastPathExit;
  if (job.fast) {
    if (fastPathExit === null) {
      const security = matchRules(diff, [...BUILTIN_RULES.security, ...(config.reviewRules.security ?? [])]);
      const max = jobSettings(job, config).fastPathMaxLines;
      const lines = security.length > 0 ? 0 : await stackChangedLines(project, job);
      const reason = security.length > 0 ? `a security rule matches (${security[0]})` : lines > max ? `the diff changes ${lines} lines (fastPathMaxLines is ${max})` : null;
      if (reason !== null) fastPathExit = { reason, at: new Date().toISOString() };
    }
    if (fastPathExit !== null) {
      const exit = `fast path exit: ${fastPathExit.reason}`;
      reviewers = (["reviewer-code", "reviewer-security", "reviewer-ui"] as const).map((name) => ({
        name,
        reasons: [exit, ...(reviewers.find((r) => r.name === name)?.reasons ?? [])],
        carried: false,
        incremental: null,
      }));
    }
  }
  const open = openSlices(job);
  const reviewedHeads = Object.fromEntries(open.map((s) => [String(s.n), s.headCommit ?? ""]));
  if (jobSettings(job, config).incrementalReview && reviewRound(job) >= 2 && job.reviewedHeads !== null && job.reviewers !== null) {
    reviewers = await splitReviewers(project, job, config, reviewers, job.reviewedHeads);
  }
  const updated = await updateJob(project, job.id, (j) => ({ ...transition(j, "reviewing", { allGatesPass: true }), reviewers, fastPathExit, reviewedHeads }));
  const lines = reviewers.map((r) => `- ${r.name}: ${r.reasons.join("; ")}`).join("\n");
  await appendFile(join(jobDir(project, job.id), "ledger.md"), `\n## Review round ${reviewRound(job)}: reviewers\n\n${lines}\n`);
  return updated;
}

type Chosen = NonNullable<Job["reviewers"]>;

/**
 * Round >= 2 of a cycle with incrementalReview on: reviewers with blocking findings last round, reviewers whose rules
 * match the fix diff (reviewer-code always) and reviewers selected for the first time rerun; the others carry their
 * previous result forward (copied into the new round folder).
 */
async function splitReviewers(project: Project, job: Job, config: Config, chosen: Chosen, heads: Record<string, string>): Promise<Chosen> {
  const open = openSlices(job);
  const previousTop = heads[String(Math.max(...Object.keys(heads).map(Number)))];
  const top = open.at(-1)?.headCommit;
  if (!previousTop || !top) return chosen;
  const diff = await fixDiff(project, job, previousTop);
  const changes = open
    .filter((s) => heads[String(s.n)] !== s.headCommit)
    .map((s) => ({ slice: s.n, from: heads[String(s.n)] ?? s.parentCommit ?? "?", to: s.headCommit ?? "?" }));
  const previousDir = reviewsDir(project, job, reviewRound(job) - 1);
  const dir = reviewsDir(project, job, reviewRound(job));
  await mkdir(dir, { recursive: true });
  const out: Chosen = [];
  for (const r of chosen) {
    const file = join(previousDir, `${r.name}.json`);
    const before = job.reviewers!.find((p) => p.name === r.name);
    const result = before && existsSync(file) ? await readReview(file, job) : null;
    if (!result || "problem" in result) {
      out.push({ ...r, carried: false, incremental: null });
      continue;
    }
    const surface = r.name === "reviewer-security" ? "security" : r.name === "reviewer-ui" ? "ui" : null;
    const matched = surface === null ? ["always"] : matchRules(diff, [...BUILTIN_RULES[surface], ...(config.reviewRules[surface] ?? [])]);
    const open_ = result.review.findings.some((f) => f.severity !== "minor");
    if (open_ || matched.length > 0) {
      out.push({ ...r, reasons: [...r.reasons, ...(open_ ? ["reran: findings last round"] : []), ...(matched.length > 0 ? [`reran: ${matched[0]}`] : [])], carried: false, incremental: { previousResult: file, changes } });
    } else {
      await copyFile(file, join(dir, `${r.name}.json`));
      if (existsSync(join(previousDir, `${r.name}.md`))) await copyFile(join(previousDir, `${r.name}.md`), join(dir, `${r.name}.md`));
      out.push({ ...r, reasons: [...r.reasons, "carried: nothing in the fix touches its rules"], carried: true, incremental: null });
    }
  }
  return out;
}

export const reviewStartCommand: Command = {
  usage: "<id>   move a job whose slices all passed the gate to the final review",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost review-start <id>");
    const project = await findProject(ctx.cwd);
    const job = await startReview(project, await resolveJob(project, args[0]!));
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state })}\n`);
    else ctx.err(`${job.id}: ${job.state === "blocked" ? "blocked (worktrees not clean; see blocked.md)" : "reviewing"}\n`);
    return job.state === "blocked" ? 4 : 0;
  },
};
