import type { Command } from "../cli.js";
import { EXIT, usageError } from "../errors.js";
import { gate } from "../gate.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";

export function parseSliceArg(text: string): number {
  if (!/^[1-9]\d*$/.test(text)) throw usageError(`invalid slice number "${text}"`);
  return Number(text);
}

export const gateCommand: Command = {
  usage: "<id> <slice>   run the checks in the slice's worktree (exit 0 PASS, 1 FAIL, 4 blocked)",
  async run(args, ctx) {
    if (args.length !== 2) throw usageError("usage: vost gate <id> <slice>");
    const n = parseSliceArg(args[1]!);
    const project = await findProject(ctx.cwd);
    const job = await resolveJob(project, args[0]!);
    const r = await gate(project, job, n);
    if (ctx.json) ctx.out(`${JSON.stringify(r)}\n`);
    else {
      const lines = r.checks.map((c) => `  ${c.name.padEnd(12)} ${c.outcome} (${c.seconds}s)`);
      ctx.err(`${job.id} slice ${n}: gate ${r.verdict.toUpperCase()}\n${lines.join("\n")}${lines.length ? "\n" : ""}`);
      if (r.protectedChanges.length) ctx.err(`protected files changed: ${r.protectedChanges.join(", ")}\n`);
      if (r.verdict === "blocked") ctx.err("the job is blocked; see blocked.md in the job folder\n");
    }
    return r.verdict === "pass" ? EXIT.ok : r.verdict === "fail" ? EXIT.verdict : EXIT.blocked;
  },
};
