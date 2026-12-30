import { appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "../cli.js";
import { refused, usageError } from "../errors.js";
import { pendingProtectedFile } from "../gate.js";
import { jobDir, resolveJob, updateJob } from "../job/store.js";
import { transition } from "../job/transitions.js";
import { findProject } from "../paths.js";
import { readText, report, takeRef, takeTextFile } from "./common.js";

export const answerCommand: Command = {
  usage: "<id> [--text-file <path>]   answer a blocked job; the text is read from stdin or the file",
  async run(args, ctx) {
    const { rest: plain, file } = takeTextFile(args);
    const { ref, rest } = takeRef(plain, "vost answer <id> [--text-file <path>]");
    if (rest.length > 0) throw usageError("usage: vost answer <id> [--text-file <path>]");
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    if (found.state !== "blocked" || found.resumeState === null) {
      throw refused(`job ${found.id} is not blocked (state ${found.state})`);
    }
    const text = await readText(ctx, "the answer", file);
    const job = await updateJob(project, found.id, (j) => {
      if (j.state !== "blocked" || j.resumeState === null) throw refused(`job ${j.id} is no longer blocked`);
      return transition(j, j.resumeState, {});
    });
    await rm(pendingProtectedFile(project, job.id), { force: true });
    await appendFile(join(jobDir(project, job.id), "blocked.md"), `\n## Answer ${new Date().toISOString()}\n\n${text}\n`);
    report(ctx, job, `${job.id}: answer recorded, back to ${job.state}`);
    return 0;
  },
};
