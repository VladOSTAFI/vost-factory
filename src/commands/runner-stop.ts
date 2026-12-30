import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { findProject } from "../paths.js";
import { releaseRunner } from "../runner.js";

export const runnerStopCommand: Command = {
  usage: "<session-id>   release the runner lock held by this session",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost runner-stop <session-id>");
    const project = await findProject(ctx.cwd);
    const released = await releaseRunner(project, args[0]!);
    if (ctx.json) ctx.out(`${JSON.stringify({ released })}\n`);
    else ctx.err(released ? "runner lock released\n" : "no runner lock was held\n");
    return 0;
  },
};
