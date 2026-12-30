import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { decide, type HookInput } from "../hook.js";
import { readRunnerLock, type RunnerLock } from "../lock.js";
import { findProject } from "../paths.js";

function parseInput(raw: string): HookInput {
  const v: unknown = JSON.parse(raw);
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("hook input is not a JSON object");
  return v as HookInput;
}

export const hookCommand: Command = {
  usage: "pre-tool-use   Claude Code hook entrypoint: reads the hook JSON on stdin (used by hooks/hooks.json)",
  async run(args, ctx) {
    if (args[0] !== "pre-tool-use") throw usageError("usage: vost hook pre-tool-use");
    let input: HookInput;
    try {
      input = parseInput(await ctx.stdin());
    } catch (e) {
      ctx.err(`vost hook: ignoring malformed input (${(e as Error).message}); allowing\n`);
      return 0;
    }
    let lock: RunnerLock | null = null;
    let vostDir: string | null = null;
    try {
      const project = await findProject(typeof input.cwd === "string" ? input.cwd : ctx.cwd);
      vostDir = project.vostDir;
      lock = await readRunnerLock(project);
    } catch {
      /* not inside a git project: only the agent rules apply */
    }
    const d = decide(input, lock, vostDir);
    if (d.deny) {
      ctx.out(
        `${JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason },
        })}\n`,
      );
    }
    return 0;
  },
};
