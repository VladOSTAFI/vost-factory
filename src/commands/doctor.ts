import type { Command } from "../cli.js";
import { doctor } from "../doctor.js";
import { EXIT } from "../errors.js";
import { findProject } from "../paths.js";

export const doctorCommand: Command = {
  usage: "check tools, versions, auth and git setup (exit 4 if something required is missing)",
  async run(_args, ctx) {
    const project = await findProject(ctx.cwd);
    const findings = await doctor(project, { run: ctx.run });
    const failed = findings.filter((f) => !f.ok && !f.warn);

    if (ctx.json) {
      ctx.out(`${JSON.stringify({ ok: failed.length === 0, findings }, null, 2)}\n`);
    }
    for (const f of findings) {
      const mark = f.ok ? "ok  " : f.warn ? "warn" : "FAIL";
      ctx.err(`${mark} ${f.check}${f.detail ? ` (${f.detail})` : ""}\n`);
      if (!f.ok && f.fix) ctx.err(`       fix: ${f.fix}\n`);
    }
    return failed.length === 0 ? EXIT.ok : EXIT.blocked;
  },
};
