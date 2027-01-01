import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { resolveJob } from "../job/store.js";
import { findProject } from "../paths.js";
import { publish } from "../publish.js";

export const publishCommand: Command = {
  usage: "<id>   push the branches and open draft PRs (or, with publish=local in the config, finish without GitHub); safe to run again (exit 3 refused, 4 blocked)",
  async run(args, ctx) {
    if (args.length !== 1) throw usageError("usage: vost publish <id>");
    const project = await findProject(ctx.cwd);
    const job = await publish(project, await resolveJob(project, args[0]!));
    if (job.publishedLocally) {
      const branches = [...job.slices].filter((x) => x.state !== "merged").sort((a, b) => a.n - b.n).map((x) => x.branch);
      if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state, publishedLocally: true, branches })}\n`);
      else ctx.err(`${job.id}: finished locally; nothing was pushed. Branches, bottom first:\n${branches.map((b) => `  ${b}\n`).join("")}`);
      return 0;
    }
    const prs = [...job.slices].sort((a, b) => a.n - b.n).map((s) => ({ slice: s.n, number: s.pr?.number ?? null, url: s.pr?.url ?? null }));
    if (ctx.json) ctx.out(`${JSON.stringify({ id: job.id, state: job.state, prs })}\n`);
    else ctx.err(`${job.id}: ${job.state}\n${prs.map((p) => `  slice ${p.slice}: ${p.url}\n`).join("")}`);
    return 0;
  },
};
