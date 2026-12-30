import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { restack } from "../restack.js";
import { parseSliceArg } from "./gate.js";

export const restackCommand: Command = {
  usage: "<id> <slice> [--continue|--abort]   rebase the slices above a changed slice (exit 0 done, 1 conflict, 4 blocked)",
  async run(args, ctx) {
    const flags = args.filter((a) => a.startsWith("--"));
    const pos = args.filter((a) => !a.startsWith("--"));
    if (pos.length !== 2 || flags.length > 1 || (flags[0] !== undefined && flags[0] !== "--continue" && flags[0] !== "--abort")) {
      throw usageError("usage: vost restack <id> <slice> [--continue|--abort]");
    }
    const n = parseSliceArg(pos[1]!);
    const project = await findProject(ctx.cwd);
    const job = await resolveJob(project, pos[0]!);
    const mode = flags[0] === "--continue" ? "continue" : flags[0] === "--abort" ? "abort" : undefined;
    const r = await restack(project, job, n, mode);
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, slice: n, ...r })}\n`);
    else if (r.status === "done") ctx.err(`${job.id}: slices ${n} and above are restacked and stale; run the gate again\n`);
    else ctx.err(`${job.id}: conflict in ${r.worktree}\n${r.files.map((f) => `  ${f}\n`).join("")}`);
    return r.status === "done" ? 0 : 1;
  },
};
