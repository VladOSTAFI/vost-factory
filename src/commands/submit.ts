import type { Command } from "../cli.js";
import { refused } from "../errors.js";
import { documentFacts } from "../job/approvals.js";
import { resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { report, takeRef } from "./common.js";

export const submitCommand: Command = {
  usage: "<id>   send the finished design (or plan) for your approval",
  async run(args, ctx) {
    const { ref } = takeRef(args, "vost submit <id>");
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    const to = found.state === "design" ? "design_review" : found.state === "plan" ? "plan_review" : null;
    if (!to) throw refused(`nothing to submit: job ${found.id} is in state ${found.state}`);
    const facts = await documentFacts(project, found);
    const job = await updateJob(project, found.id, (j) => {
      if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile`);
      return transition(j, to, facts);
    });
    report(ctx, job, `${job.id}: ${job.state}; waiting for /vost:approve`);
    return 0;
  },
};
