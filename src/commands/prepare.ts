import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { prepareSlice, worktreePath } from "../worktrees.js";
import { parseSliceArg } from "./gate.js";

export const prepareCommand: Command = {
  usage: "<id> <slice>   create the slice's branch and worktree and run setup",
  async run(args, ctx) {
    if (args.length !== 2) throw usageError("usage: vost prepare <id> <slice>");
    const n = parseSliceArg(args[1]!);
    const project = await findProject(ctx.cwd);
    const job = await resolveJob(project, args[0]!);
    const slice = await prepareSlice(project, job, n);
    const dir = worktreePath(project, slice);
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, slice: n, branch: slice.branch, worktree: dir, parentCommit: slice.parentCommit, headCommit: slice.headCommit })}\n`);
    else ctx.err(`${job.id}: slice ${n} ready on ${slice.branch}\nworktree: ${dir}\nparent: ${slice.parentCommit}\n`);
    return 0;
  },
};
