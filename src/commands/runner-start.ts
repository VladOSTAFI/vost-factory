import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { findProject } from "../paths.js";
import { acquireRunner } from "../runner.js";

export const runnerStartCommand: Command = {
  usage: "<session-id> [--force]   take the project's runner lock (refused while another session holds it)",
  async run(args, ctx) {
    const force = args.includes("--force");
    const rest = args.filter((a) => a !== "--force");
    if (rest.length !== 1) throw usageError("usage: vost runner-start <session-id> [--force]");
    const project = await findProject(ctx.cwd);
    const lock = await acquireRunner(project, rest[0]!, { force });
    if (ctx.json) ctx.out(`${JSON.stringify(lock)}\n`);
    else ctx.err(`runner lock taken: session ${lock.sessionId}, process ${lock.pid}, since ${lock.startedAt}\n`);
    return 0;
  },
};
