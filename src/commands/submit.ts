import { readFile } from "node:fs/promises";
import type { Command } from "../cli.js";
import { branchProblemText, checkBranches } from "../branches.js";
import { refused } from "../errors.js";
import { docPath, documentFacts, requireFastPathAllowed } from "../job/approvals.js";
import { SliceSchema, type Job } from "../job/schema.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { parsePlan, planErrorText } from "../plan/parse.js";
import { report, takeRef } from "./common.js";

export const submitCommand: Command = {
  usage: "<id>   send the finished design (or plan) for your approval",
  async run(args, ctx) {
    const { ref } = takeRef(args, "vost submit <id>");
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    const to = found.state === "design" ? "design_review" : found.state === "plan" ? "plan_review" : null;
    if (!to) throw refused(`nothing to submit: job ${found.id} is in state ${found.state}`);

    let slices: Job["slices"] | null = null;
    let fast = false;
    if (found.state === "plan") {
      const text = await readFile(docPath(project, found, "plan"), "utf8").catch(() => null);
      if (text === null) throw refused("plan.md does not exist");
      const parsed = parsePlan(text);
      if (Array.isArray(parsed)) throw refused(`plan.md is invalid:\n${planErrorText(parsed)}`);
      fast = parsed.slices.some((s) => s.fast === true);
      await requireFastPathAllowed(project, fast);
      const problems = await checkBranches(project, parsed.slices.map((s) => s.branch), { jobId: found.id });
      if (problems.length > 0) throw refused(`the plan's branch names cannot be used:\n${branchProblemText(problems)}`);
      slices = parsed.slices.map((s) =>
        SliceSchema.parse({ n: s.n, title: s.title, branch: s.branch, surfaces: s.surfaces, worktree: `../.worktrees-${project.name}/${s.branch}` }),
      );
    }

    const facts = await documentFacts(project, found);
    const job = await updateJob(project, found.id, (j) => {
      if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile`);
      const next = transition(j, to, facts);
      return slices ? { ...next, slices, fast } : next;
    });
    report(ctx, job, `${job.id}: ${job.state}; waiting for /vost:approve`);
    return 0;
  },
};
