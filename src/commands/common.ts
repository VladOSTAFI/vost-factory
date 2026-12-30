import type { Ctx } from "../cli.js";
import { readFile } from "node:fs/promises";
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
export async function readText(ctx: Ctx, what: string, file: string | null = null): Promise<string> {
  const text = file === null ? await ctx.stdin() : await readFileArg(file, what);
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

/** Reads a file the model wrote with its Write tool: text never passes through a shell heredoc. */
export async function readFileArg(file: string, what: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    throw usageError(`cannot read ${what} from ${file}: ${(e as Error).message}`);
  }
}

/** Removes `--text-file <path>` from args. */
export function takeTextFile(args: string[]): { rest: string[]; file: string | null } {
  const i = args.indexOf("--text-file");
  if (i < 0) return { rest: args, file: null };
  const file = args[i + 1];
  if (file === undefined || file === "") throw usageError("--text-file needs a path");
  return { rest: [...args.slice(0, i), ...args.slice(i + 2)], file };
}
