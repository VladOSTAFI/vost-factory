import { loadConfig } from "./config.js";
import { blocked } from "./errors.js";
import { run } from "./exec.js";
import type { Job } from "./job/schema.js";
import { slugify } from "./job/store.js";
import type { Project } from "./paths.js";

/** SPEC section 5, Branches. The job ID never appears in the name. */
export function suggestBranch(job: Job, slice: { title: string }, total: number): string {
  const stem = job.source.ticket ?? slugify(job.title);
  return total <= 1 ? `feature/${stem}` : `feature/${stem}-${slugify(slice.title)}`;
}

export type BranchProblem = {
  name: string;
  kind: "invalid" | "duplicate" | "job-id" | "exists-local" | "exists-remote" | "conflict";
  message: string;
};

export type BranchOpts = { remote?: string; jobId?: string };

async function git(project: Project, args: string[]) {
  return run("git", args, { cwd: project.root, timeoutMs: 60_000 });
}

/** Names of the branches on `remote`, or null when the project has no such remote. */
export async function remoteBranches(project: Project, remote: string): Promise<string[] | null> {
  const remotes = await git(project, ["remote"]);
  if (remotes.code !== 0 || !remotes.stdout.split(/\r?\n/).includes(remote)) return null;
  const r = await git(project, ["ls-remote", "--heads", remote]);
  if (r.code !== 0) throw blocked(`cannot list the branches of remote "${remote}": ${(r.stderr || r.spawnError || "git failed").trim()}`);
  return r.stdout
    .split(/\r?\n/)
    .map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1])
    .filter((n): n is string => n !== undefined);
}

/** True when one name is the other, or a path prefix of it: git cannot hold both. */
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Checks that every name can be created: valid, unique, no job ID, not present locally or on the remote. */
export async function checkBranches(project: Project, names: string[], opts: BranchOpts = {}): Promise<BranchProblem[]> {
  const remote = opts.remote ?? (await loadConfig(project).then((c) => c.config.remote, () => "origin"));
  const problems: BranchProblem[] = [];
  const add = (name: string, kind: BranchProblem["kind"], message: string) => problems.push({ name, kind, message });

  const local = (await git(project, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).stdout
    .split(/\r?\n/)
    .filter(Boolean);
  const remoteNames = (await remoteBranches(project, remote)) ?? [];

  const seen: string[] = [];
  for (const name of names) {
    const fmt = await git(project, ["check-ref-format", "--branch", name]);
    if (fmt.code !== 0 || name.startsWith("-")) {
      add(name, "invalid", `${name} is not a valid branch name`);
      continue;
    }
    if (opts.jobId && name.toLowerCase().includes(opts.jobId.toLowerCase())) {
      add(name, "job-id", `${name} contains the job ID; branch names never do`);
    }
    if (seen.some((s) => overlaps(s, name))) add(name, "duplicate", `${name} clashes with another slice's branch name`);
    seen.push(name);

    for (const [where, list, kind] of [
      ["locally", local, "exists-local"],
      [`on ${remote}`, remoteNames, "exists-remote"],
    ] as const) {
      const hit = list.find((e) => overlaps(e, name));
      if (!hit) continue;
      if (hit === name) add(name, kind, `branch ${name} already exists ${where}; choose another name`);
      else add(name, "conflict", `branch ${name} cannot be created: ${hit} exists ${where} and git cannot hold both names`);
    }
  }
  return problems;
}

export const branchProblemText = (ps: BranchProblem[]) => ps.map((p) => `  ${p.message}`).join("\n");
