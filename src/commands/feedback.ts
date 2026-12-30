import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { startFeedback } from "../feedback.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { parseSliceArg } from "./gate.js";
import { readText, report, takeRef, takeTextFile } from "./common.js";

const USAGE = "vost feedback <id> [--slice <n>] [--text-file <path>]";

export const feedbackCommand: Command = {
  usage: "<id> [--slice <n>]   send change requests after the PRs are open; the text is read from --text-file or stdin",
  async run(args, ctx) {
    const { rest: plain, file } = takeTextFile(args);
    const { ref, rest } = takeRef(plain, USAGE);
    let about: number | null = null;
    if (rest.length > 0) {
      if (rest[0] !== "--slice" || rest.length !== 2) throw usageError(`usage: ${USAGE}`);
      about = parseSliceArg(rest[1]!);
    }
    const project = await findProject(ctx.cwd);
    const found = await resolveJob(project, ref);
    const text = await readText(ctx, "the feedback", file);
    const r = await startFeedback(project, found, text, about);
    for (const w of r.refresh.warnings) ctx.err(`vost: warning: ${w}\n`);
    const routed = r.routedTo === null ? "" : `; it was about a merged slice, so it goes to slice ${r.routedTo}`;
    report(ctx, r.job, `${r.job.id}: feedback ${r.k} saved, back to ${r.job.state}${routed}; continue with /vost:run`, { feedback: r.k, routedTo: r.routedTo });
    return 0;
  },
};
