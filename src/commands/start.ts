import type { Command } from "../cli.js";
import { startById } from "../start.js";
import { findProject } from "../paths.js";
import { report, takeRef } from "./common.js";

export const startCommand: Command = {
  usage: "<id>   move a queued job to building (checks approvals, a free slot and the baseline)",
  async run(args, ctx) {
    const { ref } = takeRef(args, "vost start <id>");
    const project = await findProject(ctx.cwd);
    const job = await startById(project, ref);
    report(ctx, job, `${job.id}: building`);
    return 0;
  },
};
