import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { refused } from "../errors.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { readText, report, takeRef } from "./common.js";

export const answerCommand: Command = {
  usage: "<id>   answer a blocked job; the text is read from stdin",
  async run(args, ctx) {
    const { ref } = takeRef(args, "vost answer <id>");
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    if (found.state !== "blocked" || found.resumeState === null) {
      throw refused(`job ${found.id} is not blocked (state ${found.state})`);
    }
    const text = await readText(ctx, "the answer");
    const job = await updateJob(project, found.id, (j) => {
      if (j.state !== "blocked" || j.resumeState === null) throw refused(`job ${j.id} is no longer blocked`);
      return transition(j, j.resumeState, {});
    });
    await appendFile(join(jobDir(project, job.id), "blocked.md"), `\n## Answer ${new Date().toISOString()}\n\n${text}\n`);
    report(ctx, job, `${job.id}: answer recorded, back to ${job.state}`);
    return 0;
  },
};
