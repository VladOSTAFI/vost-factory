import type { Ctx } from "../cli.js";
import { usageError } from "../errors.js";
import type { Job } from "../job/schema.js";

/** Splits `<ref> [flags]`. The reference is validated by resolveJob; here it only has to be present. */
export function takeRef(args: string[], usage: string): { ref: string; rest: string[] } {
  const [ref, ...rest] = args;
  if (ref === undefined || ref === "") throw usageError(`usage: ${usage}`);
  return { ref, rest };
}

export const summary = (job: Job) => ({ id: job.id, title: job.title, state: job.state, resumeState: job.resumeState });

/** JSON on stdout with --json, otherwise the message on stderr. */
export function report(ctx: Ctx, job: Job, message: string, extra: Record<string, unknown> = {}): void {
  if (ctx.json) ctx.out(`${JSON.stringify({ ...summary(job), ...extra })}\n`);
  else ctx.err(`${message}\n`);
}

/** Reads the free text a skill passes through stdin. */
export async function readText(ctx: Ctx, what: string): Promise<string> {
  const text = await ctx.stdin();
  if (text.trim() === "") throw usageError(`${what} is empty: send the text on stdin`);
  return text.replace(/\s+$/, "");
}

/**
 * Skills pass the user's argument on stdin (`--ref-stdin`, quoted heredoc) so it is never
 * expanded by a shell. Returns the reference ("" when none was given).
 */
export async function refFrom(args: string[], ctx: Ctx): Promise<string> {
  if (args[0] === "--ref-stdin") {
    if (args.length > 1) throw usageError("--ref-stdin takes no other arguments");
    return (await ctx.stdin()).trim();
  }
  if (args.length > 1) throw usageError("expected a single job reference");
  return args[0] ?? "";
}
