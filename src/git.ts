import { run } from "./exec.js";

/** Runs git and returns trimmed stdout, or null when git fails. */
export async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  const r = await run("git", args, { cwd, timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout.trim() : null;
}
