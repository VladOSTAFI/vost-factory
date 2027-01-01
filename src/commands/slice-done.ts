import { existsSync } from "node:fs";
import { appendFile, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Command } from "../cli.js";
import { git } from "../base.js";
import { loadConfig } from "../config.js";
import { blocked, refused, usageError } from "../errors.js";
import { gitOut } from "../git.js";
import { blockJob } from "../job/blocking.js";
import { docPath, requireApproved } from "../job/approvals.js";
import type { Job, Slice } from "../job/schema.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { findProject, type Project } from "../paths.js";
import { jobSettings } from "../settings.js";
import { parsePlan } from "../plan/parse.js";
import { ensureWorktree } from "../worktrees.js";
import { parseSliceArg } from "./gate.js";

const ResultSchema = z.strictObject({
  status: z.enum(["ready", "blocked"]),
  tasks: z.array(z.number().int().min(1)),
  question: z.string().optional(),
});

const sliceOf = (job: Job, n: number): Slice => {
  const s = job.slices.find((x) => x.n === n);
  if (!s) throw refused(`job ${job.id} has no slice ${n}`);
  return s;
};

/** Plans the slice's tasks from plan.md; empty when the plan is gone or invalid. */
async function plannedTasks(project: Project, job: Job, n: number): Promise<number[]> {
  const text = await readFile(docPath(project, job, "plan"), "utf8").catch(() => "");
  const parsed = parsePlan(text);
  return Array.isArray(parsed) ? [] : (parsed.slices.find((s) => s.n === n)?.tasks ?? []);
}

/**
 * The finish problems of a slice are fixable once: the first one is written to finish-feedback.md and
 * refused so the slice-lead runs again; the second one in a row blocks the job.
 */
async function fail(project: Project, job: Job, n: number, sliceDir: string, reason: string): Promise<never> {
  const marker = join(sliceDir, "finish-failures");
  if (!existsSync(marker)) {
    await writeFile(marker, "1\n");
    await writeFile(join(sliceDir, "finish-feedback.md"), `# The CLI refused to finish slice ${n}\n\n${reason}\n`);
    throw refused(`slice ${n} is not finished: ${reason} (the slice-lead gets one more run)`);
  }
  await rm(marker, { force: true });
  await blockJob(
    project,
    job,
    `Slice ${n} could not be finished after a retry: ${reason}.`,
    "Look at the worktree and the slice folder, fix what is missing, then answer with /vost:answer.",
  );
  throw blocked(`slice ${n} is not finished: ${reason}; the job is blocked`);
}

/**
 * building -> gating, when the slice-lead's result is ready, the tree is clean, there are new commits,
 * every planned task has a report and no commit message names the job. A result with status blocked
 * blocks the job with the lead's question. Past `maxRounds` failed gates the job is blocked instead.
 */
export async function finishSlice(project: Project, found: Job, n: number): Promise<Slice> {
  const job = await resolveJob(project, found.id);
  await requireApproved(project, job, ["building"], `vost slice-done ${job.id} ${n}`);
  const slice = sliceOf(job, n);
  if (slice.state === "gating" || slice.state === "passed") return slice;
  if (slice.state !== "building") throw refused(`slice ${n} is in state ${slice.state}, not building`);
  if (slice.parentCommit === null) throw refused(`slice ${n} has not been prepared; run vost prepare first`);
  const { config } = await loadConfig(project);
  const sliceDir = join(jobDir(project, job.id), "slices", String(n));
  await mkdir(sliceDir, { recursive: true });
  const dir = await ensureWorktree(project, job, n);
  const head = (await gitOut(dir, ["rev-parse", "HEAD"])) ?? "";

  if (slice.gate?.verdict === "fail" && slice.attempt >= config.maxRounds + slice.extraRounds && head === slice.gate.commit) {
    await updateJob(project, job.id, (j) => ({ ...j, slices: j.slices.map((s) => (s.n === n ? { ...s, extraRounds: s.extraRounds + 1 } : s)) }));
    await blockJob(
      project,
      job,
      `Slice ${n} failed the gate ${slice.attempt} times (maxRounds is ${config.maxRounds}${slice.extraRounds ? `, plus ${slice.extraRounds} granted` : ""}). The last log is ${join(sliceDir, `gate-${slice.gateLog ?? slice.attempt}.log`)}.`,
      "Answering with /vost:answer grants exactly one more round for this slice (give the lead guidance in the answer); if that round fails too, the job is blocked again. Or cancel or revise the job.",
    );
    throw blocked(`slice ${n} used all ${config.maxRounds} rounds; the job is blocked`);
  }

  let result: z.output<typeof ResultSchema>;
  try {
    result = ResultSchema.parse(JSON.parse(await readFile(join(sliceDir, "result.json"), "utf8")));
  } catch (e) {
    const why = e instanceof z.ZodError ? "invalid" : "missing or not valid JSON";
    return fail(project, job, n, sliceDir, `${join(sliceDir, "result.json")} is ${why}; write {"status":"ready"|"blocked","tasks":[...]} there`);
  }

  if (result.status === "blocked") {
    const question = result.question?.trim() || "The slice-lead reported blocked without a question; read ledger.md in the job folder.";
    await blockJob(project, job, `The slice-lead of slice ${n} cannot continue.`, question);
    await rm(join(sliceDir, "result.json"), { force: true });
    return slice;
  }

  const planned = await plannedTasks(project, job, n);
  const missing = planned.filter((k) => !existsSync(join(sliceDir, `task-${k}-report.md`)) || !result.tasks.includes(k));
  if (planned.length === 0) return fail(project, job, n, sliceDir, "plan.md no longer lists this slice's tasks");
  if (missing.length > 0) return fail(project, job, n, sliceDir, `no report or no result entry for task(s) ${missing.join(", ")}`);
  if (jobSettings(job, config).taskReview === "always") {
    const unreviewed = planned.filter((k) => !existsSync(join(sliceDir, `task-${k}-review.md`)));
    if (unreviewed.length > 0) return fail(project, job, n, sliceDir, `no review for task(s) ${unreviewed.join(", ")}; dispatch vost:task-reviewer for each task and keep its review in task-<k>-review.md`);
  }
  const dirty = await gitOut(dir, ["status", "--porcelain"]);
  if (dirty) return fail(project, job, n, sliceDir, `the worktree has uncommitted changes:\n${dirty}`);
  if (slice.gate?.verdict === "fail" && head === slice.gate.commit) {
    return fail(project, job, n, sliceDir, "there are no new commits since the gate failed; fix the failing checks with new commits");
  }
  if (head === slice.parentCommit || (await git(project, ["merge-base", "--is-ancestor", slice.parentCommit, head], dir)).code !== 0) {
    return fail(project, job, n, sliceDir, "the branch has no new commits on top of its parent commit");
  }
  const messages = (await gitOut(dir, ["log", "--format=%B%x00", `${slice.parentCommit}..${head}`])) ?? "";
  if (messages.includes(job.id)) {
    return fail(project, job, n, sliceDir, `a commit message contains the job ID ${job.id}; reword those commits (the job ID never appears in commits)`);
  }

  const updated = await updateJob(project, job.id, (j) => ({
    ...j,
    slices: j.slices.map((s) => (s.n === n ? { ...s, state: "gating" as const, headCommit: head } : s)),
  }));
  if (job.fast) await appendFile(join(jobDir(project, job.id), "ledger.md"), `\n- Task ${planned[0]} done (fast path): ${head}\n`);
  await rm(join(sliceDir, "finish-failures"), { force: true });
  await rm(join(sliceDir, "finish-feedback.md"), { force: true });
  await rm(join(sliceDir, "result.json"), { force: true });
  return sliceOf(updated, n);
}

export const sliceDoneCommand: Command = {
  usage: "<id> <slice>   check the slice-lead's result and move the slice to the gate",
  async run(args, ctx) {
    if (args.length !== 2) throw usageError("usage: vost slice-done <id> <slice>");
    const n = parseSliceArg(args[1]!);
    const project = await findProject(ctx.cwd);
    const job = await resolveJob(project, args[0]!);
    const slice = await finishSlice(project, job, n);
    const after = await resolveJob(project, job.id);
    if (after.state === "blocked") {
      if (ctx.json) ctx.out(`${JSON.stringify({ id: after.id, slice: n, state: "blocked" })}\n`);
      else ctx.err(`${after.id}: blocked by the slice-lead's question; see blocked.md\n`);
      return 4;
    }
    if (ctx.json) ctx.out(`${JSON.stringify({ id: after.id, slice: n, state: slice.state, headCommit: slice.headCommit })}\n`);
    else ctx.err(`${after.id}: slice ${n} is ${slice.state}\n`);
    return 0;
  },
};
