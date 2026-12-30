import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { finishFeedback } from "../feedback.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";

export const feedbackDoneCommand: Command = {
  usage: "<id>   turn the reviewer's feedback findings into fix briefs (exit 0 ok or waiting, 1 asked again, 4 blocked)",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost feedback-done <id>");
    const project = await findProject(ctx.cwd);
    const r = await finishFeedback(project, await resolveJob(project, args[0]!));
    if (ctx.json) ctx.out(`${JSON.stringify({ id: r.job.id, state: r.job.state, status: r.status, slices: r.slices })}\n`);
    else ctx.err(`${r.job.id}: ${r.status === "fix" ? `findings for slice(s) ${r.slices.join(", ")}` : r.status}${r.job.state === "blocked" ? " (blocked; see blocked.md)" : ""}\n`);
    if (r.status === "blocked") return 4;
    return r.status === "ask-again" ? 1 : 0;
  },
};
