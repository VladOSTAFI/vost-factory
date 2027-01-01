import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { blocked, refused } from "./errors.js";
import { run } from "./exec.js";
import { gateValid } from "./gate.js";
import { gitOut } from "./git.js";
import { blockJob } from "./job/blocking.js";
import type { Job, Slice } from "./job/schema.js";
import { jobDir, resolveJob, updateJob } from "./job/store.js";
import { transition } from "./job/transitions.js";
import type { Project } from "./paths.js";
import { prBody, prTitle } from "./prBody.js";
import { ghBinary, ghStack, initStack, StackError, viewStack, type StackOpts } from "./stack.js";
import { worktreePath } from "./worktrees.js";

type Pr = { number: number; url: string; isDraft: boolean; baseRefName: string; headRefName: string; state: string };

const FIELDS = "number,url,isDraft,baseRefName,headRefName,state";

const gh = (cwd: string, args: string[], opts: StackOpts, input?: string) => run(ghBinary(opts), args, { cwd, input, timeoutMs: 120_000 });
const why = (r: { stderr: string; stdout: string; spawnError?: string }) => (r.stderr || r.stdout || r.spawnError || "").trim();

/** `gh pr view <branch>`; null when the branch has no PR. */
async function viewPr(cwd: string, branch: string, opts: StackOpts): Promise<Pr | null> {
  const r = await gh(cwd, ["pr", "view", branch, "--json", FIELDS], opts);
  if (r.code !== 0) {
    if (/no pull requests? found/i.test(r.stderr + r.stdout)) return null;
    throw new StackError("api", `gh pr view ${branch} failed: ${why(r)}`, r.code);
  }
  try {
    return JSON.parse(r.stdout) as Pr;
  } catch {
    throw new StackError("bad-output", `gh pr view ${branch} did not print valid JSON`);
  }
}

/** The slices that still have an open PR: after feedback some lower ones may already be merged. */
const ordered = (job: Job) => [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n);

/**
 * Looks up the PR of every slice and saves each one found to job.json right away. A PR that is not saved yet is
 * recorded as `createdByFactory` only in the phase after the submit; its draft status is checked then, once, so
 * a PR the user marks ready later is never looked at again. Returns the PRs and the factory-created non-drafts.
 */
async function reconcile(project: Project, job: Job, dir: string, opts: StackOpts, phase: "before" | "after"): Promise<{ prs: Map<number, Pr>; nonDraft: Pr[] }> {
  const prs = new Map<number, Pr>();
  const nonDraft: Pr[] = [];
  for (const s of ordered(job)) {
    const pr = await viewPr(dir, s.branch, opts);
    if (!pr) continue;
    if (pr.state !== "OPEN") throw refused(`the PR #${pr.number} of branch ${s.branch} is ${pr.state.toLowerCase()}, not open`);
    prs.set(s.n, pr);
    const saved = (await resolveJob(project, job.id)).slices.find((x) => x.n === s.n)?.pr;
    if (saved?.number === pr.number) continue;
    const createdByFactory = phase === "after";
    if (createdByFactory && !pr.isDraft) nonDraft.push(pr);
    await updateJob(project, job.id, (j) => ({ ...j, slices: j.slices.map((x) => (x.n === s.n ? { ...x, pr: { number: pr.number, url: pr.url, createdByFactory } } : x)) }));
  }
  return { prs, nonDraft };
}

async function blockNonDraft(project: Project, job: Job, nonDraft: Pr[], original: unknown): Promise<never> {
  await blockJob(
    project,
    job,
    `New PR(s) ${nonDraft.map((p) => `#${p.number}`).join(", ")} were opened as ready for review, not as drafts.`,
    "Mark them as drafts on GitHub (or close them), then answer with /vost:answer to continue publishing.",
  );
  throw blocked(`a new PR is not a draft; the job is blocked${original instanceof Error ? ` (the submit also failed: ${original.message})` : ""}`);
}

async function preconditions(project: Project, job: Job): Promise<void> {
  if (job.state !== "publishing") throw refused(`job ${job.id} is in state ${job.state}, not publishing`);
  if (ordered(job).length === 0) throw refused(`job ${job.id} has no open slices`);
  const { sha256, gateSha256 } = await loadConfig(project);
  const stale: string[] = [];
  for (const s of ordered(job)) {
    const head = existsSync(worktreePath(project, s)) ? await gitOut(worktreePath(project, s), ["rev-parse", "HEAD"]) : null;
    if (s.state !== "passed" || !gateValid(s, gateSha256, sha256) || head !== s.headCommit) stale.push(`slice ${s.n}`);
  }
  if (stale.length > 0) throw refused(`the gate result of ${stale.join(", ")} is out of date (or its worktree moved): run the gate again before publishing`);
}

async function submit(project: Project, job: Job, dir: string, opts: StackOpts, hasPrs: boolean): Promise<void> {
  const open = ordered(job);
  if (open.length === 1 && hasPrs) {
    // feedback on a single open slice: the PR exists, only the branch is updated (it may have been rebased)
    const { config } = await loadConfig(project);
    const push = await run("git", ["push", "--force-with-lease", "-u", config.remote, open[0]!.branch], { cwd: dir, timeoutMs: 120_000 });
    if (push.code !== 0) throw blocked(`git push of ${open[0]!.branch} failed: ${why(push)}`);
    return;
  }
  if (open.length === 1) {
    const { config } = await loadConfig(project);
    const s = open[0]!;
    const push = await run("git", ["push", "-u", config.remote, s.branch], { cwd: dir, timeoutMs: 120_000 });
    if (push.code !== 0) throw blocked(`git push of ${s.branch} failed: ${why(push)}`);
    const args = ["pr", "create", "--draft", "--base", job.base, "--head", s.branch, "--title", prTitle(project, job, s), "--body-file", "-"];
    const r = await gh(dir, args, opts, await prBody(project, job, s));
    if (r.code !== 0) throw new StackError("api", `gh pr create failed: ${why(r)}`, r.code);
    return;
  }
  await initStack(project, job, opts);
  await ghStack(dir, ["submit", "--auto"], opts);
}

/**
 * publishing -> pr_review. Checks the gate results, opens the PRs that are missing (draft; one slice: `gh pr create
 * --draft`, several: `gh stack submit --auto`, never `--open`), saves each PR to job.json as soon as it is known,
 * rewrites every title and body, and verifies the stack order, the base branches and that new PRs are drafts.
 * Safe to run again: PRs found on GitHub are reused, and a PR the user marked ready is never touched.
 */
export async function publish(project: Project, found: Job, opts: StackOpts = {}): Promise<Job> {
  const job = await resolveJob(project, found.id);
  // read now, not frozen per job: a user whose github job is blocked at publishing can switch to local and answer
  if ((await loadConfig(project)).config.publish === "local") return publishLocal(project, job);
  await preconditions(project, job);
  const slices = ordered(job);
  const dir = worktreePath(project, slices[0]!);

  const before = (await reconcile(project, job, dir, opts, "before")).prs;
  let failure: unknown = null;
  // after feedback the PRs exist, but the branches changed: they are pushed again (gh stack submit also updates existing PRs)
  if (slices.some((s) => !before.has(s.n)) || job.feedbackCycle > 0) {
    try {
      await submit(project, job, dir, opts, before.size > 0);
    } catch (e) {
      failure = e;
    }
  }
  // even after a failure whatever got created is saved and checked, so the next run creates only the rest
  let after: Awaited<ReturnType<typeof reconcile>>;
  try {
    after = await reconcile(project, job, dir, opts, "after");
  } catch (e) {
    if (failure instanceof Error) {
      failure.message += ` (reading the PRs afterwards also failed: ${e instanceof Error ? e.message : String(e)})`;
      throw failure;
    }
    throw e;
  }
  const { prs, nonDraft } = after;
  if (nonDraft.length > 0) await blockNonDraft(project, job, nonDraft, failure);
  if (failure) throw failure;
  const missing = slices.filter((s) => !prs.has(s.n));
  if (missing.length > 0) throw new StackError("bad-output", `no PR was found for ${missing.map((s) => s.branch).join(", ")} after submitting`);

  const fresh = await resolveJob(project, job.id);
  const lowest = slices[0]!;
  if (job.slices.some((s) => s.state === "merged" && s.n < lowest.n)) {
    // the PR above a merged one now targets the base branch
    const pr = prs.get(lowest.n)!;
    if (pr.baseRefName !== job.base) {
      const r = await gh(dir, ["pr", "edit", String(pr.number), "--base", job.base], opts);
      if (r.code !== 0) throw new StackError("api", `gh pr edit #${pr.number} --base failed: ${why(r)}`, r.code);
    }
  }
  for (const s of slices) {
    const pr = prs.get(s.n)!;
    const r = await gh(dir, ["pr", "edit", String(pr.number), "--title", prTitle(project, fresh, s), "--body-file", "-"], opts, await prBody(project, fresh, s));
    if (r.code !== 0) throw new StackError("api", `gh pr edit #${pr.number} failed: ${why(r)}`, r.code);
  }
  await verify(job, slices, dir, opts);
  return updateJob(project, job.id, (j) => transition(j, "pr_review", { prsOpen: true }));
}

/**
 * publishing -> done without GitHub (`publish: "local"`). The same preconditions as `publish`, then every open slice's
 * branch must exist locally at its recorded head and the branches must form the stack (each parent is the head of
 * the branch below), and no open slice may already have a PR (that job finishes on GitHub). The branches are listed in the ledger; nothing is pushed and `gh` is never run. Branches and
 * worktrees stay, so feedback can reopen the job cheaply.
 */
export async function publishLocal(project: Project, found: Job): Promise<Job> {
  const job = await resolveJob(project, found.id);
  await preconditions(project, job);
  const slices = ordered(job);
  const withPr = slices.filter((s) => s.pr !== null);
  if (withPr.length > 0) {
    const list = withPr.map((s) => `#${s.pr!.number} (slice ${s.n}, ${s.pr!.url})`).join(", ");
    throw refused(
      `job ${job.id} already has pull requests on GitHub: ${list}. Finishing it locally would leave them open with the code from before. Set "publish" back to "github" in .vost/config.json to publish it there (or cancel the job).`,
    );
  }
  const problems: string[] = [];
  for (const [i, s] of slices.entries()) {
    const tip = await gitOut(project.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${s.branch}`]);
    if (tip !== s.headCommit) problems.push(`branch ${s.branch} ${tip ? `is at ${tip.slice(0, 10)}, not at the recorded ${(s.headCommit ?? "?").slice(0, 10)}` : "does not exist"}`);
    const lower = slices[i - 1];
    if (lower && s.parentCommit !== lower.headCommit) problems.push(`slice ${s.n} (${s.branch}) does not sit on the head of slice ${lower.n} (${lower.branch})`);
  }
  if (problems.length > 0) throw refused(`the branches of job ${job.id} do not match the recorded stack: ${problems.join("; ")}`);
  await appendFile(
    join(jobDir(project, job.id), "ledger.md"),
    `\n## Finished locally\n\nNothing was pushed and no pull request was opened. The branches, bottom first:\n\n${slices.map((s) => `- ${s.branch} (slice ${s.n}, ${s.headCommit})`).join("\n")}\n`,
  );
  return updateJob(project, job.id, (j) => transition(j, "done", { localPublished: true }));
}

async function verify(job: Job, slices: Slice[], dir: string, opts: StackOpts): Promise<void> {
  if (slices.length > 1) {
    const view = await viewStack(dir, opts);
    const want = slices.map((s) => s.branch);
    const merged = job.slices.filter((s) => s.state === "merged").map((s) => s.branch);
    if (view.branches.filter((b) => !merged.includes(b)).join("\n") !== want.join("\n")) throw new StackError("wrong-order", `the stack is [${view.branches.join(", ")}] but the slices are [${want.join(", ")}]`);
  }
  for (const [i, s] of slices.entries()) {
    const pr = await viewPr(dir, s.branch, opts);
    if (!pr) throw new StackError("bad-output", `the PR of ${s.branch} disappeared`);
    const base = i === 0 ? job.base : slices[i - 1]!.branch;
    if (pr.baseRefName !== base) throw new StackError("wrong-order", `PR #${pr.number} of ${s.branch} has base ${pr.baseRefName}, expected ${base}`);
  }
}
