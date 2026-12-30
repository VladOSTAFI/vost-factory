import { existsSync } from "node:fs";
import type { Command } from "../cli.js";
import { refused } from "../errors.js";
import { pendingProtectedFile } from "../gate.js";
import { approveJob } from "../job/approvals.js";
import { jobDir, listJobs, resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { refFrom, summary } from "./common.js";

/** Prints to stdout: the /vost:approve skill injects this output for the user to read. */
export const approveCommand: Command = {
  usage: "[id]   approve the document that is waiting (invoked by /vost:approve only)",
  async run(args, ctx) {
    const ref = await refFrom(args, ctx);
    const project = await findProject(ctx.cwd);
    let found;
    if (ref === "") {
      const waiting = (await listJobs(project)).filter(
        (j) =>
          j.state === "design_review" ||
          j.state === "plan_review" ||
          (j.state === "blocked" && existsSync(pendingProtectedFile(project, j.id))),
      );
      if (waiting.length === 0) throw refused("nothing is waiting for approval");
      if (waiting.length > 1) {
        const list = waiting.map((j) => `  ${j.id}  ${j.state}  ${j.title}`).join("\n");
        throw refused(`several jobs are waiting for approval; name one:\n${list}`);
      }
      found = waiting[0]!;
    } else {
      found = await resolveJob(project, ref);
    }
    const { job, doc, sha256, paths } = await approveJob(project, found);
    if (ctx.json) ctx.out(`${JSON.stringify({ ...summary(job), approved: doc, sha256, ...(paths ? { paths } : {}) })}\n`);
    else {
      if (doc === "protected") {
        ctx.out(`Allowed the protected changes of job ${job.id} (${job.title}): ${(paths ?? []).join(", ")}.\n`);
        ctx.out("Each approval covers only that exact file content.\n");
      } else {
        ctx.out(`Approved the ${doc} of job ${job.id} (${job.title}).\n`);
        ctx.out(`${doc}.md sha256: ${sha256}\n`);
      }
      ctx.out(`State is now ${job.state}.\n`);
      ctx.out(`Job folder: ${jobDir(project, job.id)}\n`);
    }
    return 0;
  },
};
