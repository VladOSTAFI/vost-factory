import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { refused, usageError } from "../errors.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { readText, report, takeRef, takeTextFile } from "./common.js";

export const reviseCommand: Command = {
  usage: "<id> [--to design]   send the design or plan back; the change request is read from stdin",
  async run(args, ctx) {
    const { rest: plain, file } = takeTextFile(args);
    const { ref, rest } = takeRef(plain, "vost revise <id> [--to design] [--text-file <path>]");
    let target: "design" | "plan" | null = null;
    if (rest.length > 0) {
      if (rest[0] !== "--to" || (rest[1] !== "design" && rest[1] !== "plan") || rest.length > 2) {
        throw usageError("usage: vost revise <id> [--to design]");
      }
      target = rest[1];
    }
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    const natural = found.state === "design_review" ? "design" : found.state === "plan_review" ? "plan" : null;
    if (!natural) throw refused(`nothing to revise: job ${found.id} is in state ${found.state}`);
    const to = target ?? natural;
    if (to === "plan" && natural === "design") throw refused("a design under review can only go back to design");
    const text = await readText(ctx, "the change request", file);

    const job = await updateJob(project, found.id, (j) => {
      if (j.state !== found.state) throw refused(`job ${j.id} changed to ${j.state} meanwhile`);
      return transition(j, to, {});
    });
    const at = new Date().toISOString();
    await appendFile(join(jobDir(project, job.id), "revisions.md"), `## ${at} (${found.state} -> ${to})\n\n${text}\n\n`);
    report(ctx, job, `${job.id}: sent back to ${to}; the request is in ${join(jobDir(project, job.id), "revisions.md")}`);
    return 0;
  },
};
