import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "../cli.js";
import { loadConfig } from "../config.js";
import { usageError } from "../errors.js";
import { listJobs } from "../job/store.js";
import { nextActions } from "../next.js";
import { findProject } from "../paths.js";

/** The plugin folder: the bundle is dist/vost.mjs, one level below it. */
function pluginRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return here.endsWith(join("src", "commands")) ? join(here, "..", "..") : join(here, "..");
}

export const nextCommand: Command = {
  usage: "[--running <key,key>]   what the orchestrator should do now (use --json)",
  async run(args, ctx) {
    let running: string[] = [];
    const i = args.indexOf("--running");
    if (i >= 0) {
      const v = args[i + 1];
      if (v === undefined) throw usageError("--running needs a comma-separated list of keys");
      running = v.split(",").filter(Boolean);
    }
    if (args.length !== (i >= 0 ? 2 : 0)) throw usageError("usage: vost next [--running <key,key>]");
    const project = await findProject(ctx.cwd);
    const { config } = await loadConfig(project);
    const actions = nextActions(await listJobs(project), config, running, { project, pluginRoot: pluginRoot() });
    if (ctx.json) ctx.out(`${JSON.stringify(actions)}\n`);
    else if (actions.length === 0) ctx.err("nothing to do\n");
    else {
      for (const a of actions) {
        const what = a.kind === "cli" ? `vost ${a.args.join(" ")}` : a.kind === "agent" ? `agent ${a.agent}` : `waiting: ${a.reason}`;
        ctx.err(`${a.key.padEnd(40)} ${what}\n`);
      }
    }
    return 0;
  },
};
