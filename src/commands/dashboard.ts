import type { Command } from "../cli.js";
import { usageError } from "../errors.js";
import { startDashboard } from "../dashboard/server.js";
import { findProject } from "../paths.js";

/** Prints the URL and keeps running until the process is stopped. Read-only. */
export const dashboardCommand: Command = {
  usage: "[--port <n>]   serve a read-only dashboard of this project on 127.0.0.1 (keeps running)",
  async run(args, ctx) {
    let port: number | undefined;
    if (args.length > 0) {
      const n = Number(args[1]);
      if (args[0] !== "--port" || args.length !== 2 || !Number.isInteger(n) || n < 0 || n > 65535) throw usageError("usage: vost dashboard [--port <n>]");
      port = n;
    }
    const project = await findProject(ctx.cwd);
    const dash = await startDashboard(project, { port });
    if (ctx.json) ctx.out(`${JSON.stringify({ url: dash.url, port: dash.port, project: project.name })}\n`);
    else ctx.out(`${dash.url}\n`);
    ctx.err(`vost dashboard for ${project.name}: ${dash.url} (Ctrl+C to stop)\n`);
    await new Promise<void>((resolve) => {
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, resolve);
    });
    await dash.close();
    return 0;
  },
};
