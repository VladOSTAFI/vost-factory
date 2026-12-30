import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { blocked, VostError } from "./errors.js";
import { run, type RunResult } from "./exec.js";
import { gitOut } from "./git.js";
import { blockJob } from "./job/blocking.js";
import type { Job } from "./job/schema.js";
import type { Project } from "./paths.js";
import { worktreePath } from "./worktrees.js";

/**
 * `gh stack` exit codes (github/gh-stack README; 8 and 9 as the spec names them):
 *
 * | code | reason               | what the CLI does                                              |
 * |------|----------------------|----------------------------------------------------------------|
 * | 0    | ok                   |                                                                |
 * | 2    | not-in-stack         | `viewStack` throws; `initStack` then creates the stack         |
 * | 3    | conflict             | a rebase stopped on a conflict; `restack` handles it           |
 * | 4    | api                  | GitHub API failure: StackError                                 |
 * | 5    | bad-args             | wrong arguments or unsupported flag: StackError                |
 * | 7    | rebase-in-progress   | a rebase is already running: StackError                        |
 * | 8    | locked               | the stack is locked: retried after a pause, up to 3 retries    |
 * | 9    | not-enabled          | stacked PRs are off for the repository: the job is blocked     |
 * | else | unknown              | StackError                                                     |
 */
export const EXIT_REASONS = {
  2: "not-in-stack",
  3: "conflict",
  4: "api",
  5: "bad-args",
  7: "rebase-in-progress",
  8: "locked",
  9: "not-enabled",
} as const;

export type StackReason = (typeof EXIT_REASONS)[keyof typeof EXIT_REASONS] | "unknown" | "wrong-order" | "bad-output" | "spawn";

/** A `gh stack` failure with a named reason; exit 4 because it is an environment problem. */
export class StackError extends VostError {
  constructor(
    readonly reason: StackReason,
    message: string,
    readonly code: number | null = null,
  ) {
    super(message, 4);
    this.name = "StackError";
  }
}

export type StackOpts = {
  /** The gh binary; default `$VOST_GH` or `gh`. */
  gh?: string;
  /** Pause before a retry of exit code 8; default 2000. */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export const MAX_RETRIES = 3;

export type StackView = { base: string | null; branches: string[] };

export const ghBinary = (o: StackOpts) => o.gh ?? process.env.VOST_GH ?? "gh";
const nap = (o: StackOpts) => (o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(o.pauseMs ?? 2000);

export const reasonOf = (code: number | null): StackReason => (code === null ? "spawn" : ((EXIT_REASONS as Record<number, StackReason>)[code] ?? "unknown"));

/**
 * Runs `gh stack <args>` in `cwd`. Exit code 8 is retried after a pause, at most MAX_RETRIES times.
 * Returns the result when the code is 0 or listed in `accept`; any other code throws a StackError.
 */
export async function ghStack(cwd: string, args: string[], opts: StackOpts = {}, accept: number[] = []): Promise<RunResult> {
  for (let attempt = 0; ; attempt++) {
    const r = await run(ghBinary(opts), ["stack", ...args], { cwd, timeoutMs: 120_000 });
    if (r.code === 0 || (r.code !== null && accept.includes(r.code))) return r;
    if (r.code === 8 && attempt < MAX_RETRIES) {
      await nap(opts);
      continue;
    }
    const why = (r.stderr || r.stdout || r.spawnError || "").trim();
    throw new StackError(reasonOf(r.code), `gh stack ${args.join(" ")} failed (${r.code === null ? "did not run" : `exit ${r.code}`}, ${reasonOf(r.code)})${why ? `: ${why}` : ""}`, r.code);
  }
}

/** The shape of `gh stack view --json` is not documented, so every plausible spelling is accepted and anything else is an error. */
export function parseStackView(text: string): StackView {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new StackError("bad-output", "gh stack view --json did not print valid JSON");
  }
  const obj = (raw ?? {}) as Record<string, unknown>;
  const list = Array.isArray(raw) ? raw : (obj.branches ?? obj.stack ?? obj.prs);
  if (!Array.isArray(list)) throw new StackError("bad-output", "gh stack view --json has no list of branches");
  const names = list.map((b) => (typeof b === "string" ? b : String((b as Record<string, unknown> | null)?.name ?? (b as Record<string, unknown> | null)?.branch ?? (b as Record<string, unknown> | null)?.head ?? "")));
  if (names.some((n) => n === "")) throw new StackError("bad-output", "gh stack view --json has a branch without a name");
  const trunk = obj.trunk ?? obj.base;
  const base = typeof trunk === "string" ? trunk : trunk && typeof (trunk as Record<string, unknown>).name === "string" ? ((trunk as Record<string, unknown>).name as string) : null;
  return { base, branches: names };
}

/** `gh stack view --json` from `cwd`, bottom branch first. Exit 2 (not in a stack) throws reason `not-in-stack`. */
export async function viewStack(cwd: string, opts: StackOpts = {}): Promise<StackView> {
  const r = await ghStack(cwd, ["view", "--json"], opts);
  return parseStackView(r.stdout);
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Makes the job's branches a stack on `job.base`, in slice order. Does nothing when the stack already
 * matches; a stack with the same branches in another order (or other branches) is reported, never accepted.
 * Exit 9 blocks the job with instructions to enable stacked PRs.
 */
export async function initStack(project: Project, job: Job, opts: StackOpts = {}): Promise<void> {
  const open = [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n);
  const branches = open.map((s) => s.branch);
  const merged = job.slices.filter((s) => s.state === "merged").map((s) => s.branch);
  const first = open[0];
  const dir = first && existsSync(worktreePath(project, first)) ? worktreePath(project, first) : project.root;
  try {
    const view = await viewStack(dir, opts);
    if (same(view.branches.filter((b) => !merged.includes(b)), branches)) return;
    throw new StackError("wrong-order", `the stack is [${view.branches.join(", ")}] but the slices are [${branches.join(", ")}]; fix the stack (gh stack unstack, then run again) before publishing`);
  } catch (e) {
    if (!(e instanceof StackError) || e.reason !== "not-in-stack") await blockOn9(project, job, e);
  }
  try {
    await ghStack(dir, ["init", "--base", job.base, ...branches], opts);
  } catch (e) {
    await blockOn9(project, job, e);
  }
}

async function blockOn9(project: Project, job: Job, e: unknown): Promise<never> {
  if (e instanceof StackError && e.reason === "not-enabled") {
    await blockJob(
      project,
      job,
      "GitHub reports that stacked PRs are not enabled for this repository (gh stack exit code 9).",
      "Ask the repository admin to enable stacked pull requests (repository settings, then pull requests), then answer with /vost:answer to try again.",
    );
    throw blocked("stacked PRs are not enabled for this repository; the job is blocked");
  }
  throw e;
}

export type SyncStatus = "synced" | "diverged" | "conflict";

const isAncestor = async (cwd: string, a: string, b: string) => (await run("git", ["merge-base", "--is-ancestor", a, b], { cwd, timeoutMs: 30_000 })).code === 0;

/** The tip of every branch of the job (local and remote-tracking) and of the base: what `sync` may change. */
async function snapshot(project: Project, job: Job, remote: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const ref of [`refs/heads/${job.base}`, `refs/remotes/${remote}/${job.base}`, ...job.slices.flatMap((s) => [`refs/heads/${s.branch}`, `refs/remotes/${remote}/${s.branch}`])]) {
    out[ref] = await gitOut(project.root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  }
  return out;
}

/** True when the open branches do not form one chain (a lower tip is not under the next one), or a local branch and its remote one have diverged. */
async function chainsDiffer(project: Project, job: Job, remote: string): Promise<boolean> {
  const open = [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n);
  for (const [i, s] of open.entries()) {
    const next = open[i + 1];
    if (next && !(await isAncestor(project.root, `refs/heads/${s.branch}`, `refs/heads/${next.branch}`))) return true;
    const remoteRef = `refs/remotes/${remote}/${s.branch}`;
    if ((await gitOut(project.root, ["rev-parse", "--verify", "--quiet", remoteRef])) !== null) {
      const local = `refs/heads/${s.branch}`;
      if (!(await isAncestor(project.root, local, remoteRef)) && !(await isAncestor(project.root, remoteRef, local))) return true;
    }
  }
  return false;
}

/**
 * `gh stack sync` from the first open slice's worktree. The exit code is not trusted: the branches are compared
 * before and after. Exit 3 is a rebase conflict (the rebase is aborted): "conflict". Exit 0 with the chains
 * still not matching (sync changes nothing when local and remote stacks have diverged, yet exits 0): "diverged".
 */
export async function syncStack(project: Project, job: Job, opts: StackOpts = {}): Promise<{ status: SyncStatus; changed: boolean }> {
  const { config } = await loadConfig(project);
  const first = [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n)[0];
  const dir = first && existsSync(worktreePath(project, first)) ? worktreePath(project, first) : project.root;
  const before = JSON.stringify(await snapshot(project, job, config.remote));
  const r = await ghStack(dir, ["sync"], opts, [3]);
  if (r.code === 3) {
    await ghStack(dir, ["rebase", "--abort"], opts, [1, 2, 7]).catch(() => undefined);
    return { status: "conflict", changed: true };
  }
  const changed = JSON.stringify(await snapshot(project, job, config.remote)) !== before;
  // a changed stack that is still not one chain is as unusable as an unchanged one
  if (await chainsDiffer(project, job, config.remote)) return { status: "diverged", changed };
  return { status: "synced", changed };
}
