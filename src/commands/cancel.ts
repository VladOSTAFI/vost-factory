import type { Command } from "../cli.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { usageError } from "../errors.js";
import { refFrom, summary } from "./common.js";

/** Prints to stdout: the /vost:cancel skill injects this output. */
export const cancelCommand: Command = {
  usage: "<id>   stop a job; branches and PRs stay",
  async run(args, ctx) {
    const ref = await refFrom(args, ctx);
    if (ref === "") throw usageError("usage: vost cancel <id>");
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    const job = await updateJob(project, found.id, (j) => transition(j, "cancelled", {}));
    if (ctx.json) ctx.out(`${JSON.stringify(summary(job))}\n`);
    else ctx.out(`Cancelled job ${job.id} (${job.title}). Branches and PRs were left as they are.\n`);
    return 0;
  },
};
