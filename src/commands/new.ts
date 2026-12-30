import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command, Ctx } from "../cli.js";
import { remoteBranches } from "../branches.js";
import { loadConfig } from "../config.js";
import { readFileArg } from "./common.js";
import { refused, usageError } from "../errors.js";
import type { Source } from "../job/schema.js";
import { createJob, isFinished, jobDir, listJobs } from "../job/store.js";
import { findProject, type Project } from "../paths.js";
import { classifyInput, deriveTitle, renderRequest, sha256, splitBase } from "../request.js";

const USAGE = "vost new --type file|text|linear --ref <ref> --title <title> [--ticket <t>] [--base <b>]  (content on stdin, or --content-file <path>)\n       vost new --input-stdin   (the /vost:new argument on stdin)";

function flags(args: string[]): Map<string, string | true> {
  const known = new Set(["--type", "--ref", "--title", "--ticket", "--base", "--input-stdin", "--content-file"]);
  const out = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!known.has(a)) throw usageError(`unknown argument "${a}"\nusage: ${USAGE}`);
    if (a === "--input-stdin") out.set(a, true);
    else {
      const v = args[++i];
      if (v === undefined || v === "") throw usageError(`${a} needs a value`);
      out.set(a, v);
    }
  }
  return out;
}

/** The base must exist on the remote: the stack is built on it and PRs target it. */
async function checkBase(project: Project, base: string): Promise<void> {
  const { config } = await loadConfig(project);
  const names = await remoteBranches(project, config.remote);
  if (names === null) throw refused(`remote "${config.remote}" is not configured, so base branch "${base}" cannot be checked`);
  if (!names.includes(base)) throw refused(`base branch "${base}" does not exist on remote "${config.remote}"`);
}

type Made = { id: string; dir: string; warnings: string[] };

async function create(
  ctx: Ctx,
  p: { type: Source["type"]; ref: string; title: string; ticket?: string; base?: string; content: string },
): Promise<Made> {
  const project = await findProject(ctx.cwd);
  const { config } = await loadConfig(project);
  if (p.base !== undefined) await checkBase(project, p.base);
  const warnings: string[] = [];
  if (p.ticket) {
    const t = p.ticket.toLowerCase();
    for (const j of (await listJobs(project)).filter((j) => j.source.ticket?.toLowerCase() === t && !isFinished(j))) {
      warnings.push(`ticket ${p.ticket} already has an unfinished job: ${j.id} (${j.state})`);
    }
  }
  const source: Source = {
    type: p.type,
    ref: p.ref,
    ...(p.ticket ? { ticket: p.ticket } : {}),
    sha256: sha256(p.content),
  };
  const job = await createJob(project, { title: p.title, source, base: p.base ?? config.base });
  const dir = jobDir(project, job.id);
  const at = new Date().toISOString();
  await writeFile(join(dir, "request.md"), renderRequest(source, p.content, at));
  return { id: job.id, dir, warnings };
}

function done(ctx: Ctx, m: Made, state: string): number {
  for (const w of m.warnings) ctx.err(`warning: ${w}\n`);
  if (ctx.json) ctx.out(`${JSON.stringify({ id: m.id, state, dir: m.dir, request: join(m.dir, "request.md"), warnings: m.warnings })}\n`);
  else ctx.err(`created job ${m.id} (${state}); the request is ${join(m.dir, "request.md")}\n`);
  return 0;
}

export const newCommand: Command = {
  usage: "--type <t> --ref <r> --title <t> [--ticket <t>] [--base <b>]   create a job; the content is read from stdin",
  async run(args, ctx) {
    const f = flags(args);

    if (f.has("--input-stdin")) {
      // The skill hands over the user's argument unexpanded. Files and text are stored here, so the
      // model never retypes them; a Linear ticket is only reported, the skill reads it through MCP.
      if (f.size > 1) throw usageError("--input-stdin takes no other arguments");
      const given = (await ctx.stdin()).replace(/\r?\n$/, "");
      if (given.trim() === "") throw usageError("usage: /vost:new <markdown file | text | Linear URL> [--base <branch>]");
      const { input, base } = splitBase(given);
      const c = classifyInput(input, ctx.cwd);
      if (c.type === "linear") {
        const out = { type: "linear", url: c.url, ticket: c.ticket, base };
        if (ctx.json) ctx.out(`${JSON.stringify(out)}\n`);
        else {
          ctx.out(`Linear ticket ${c.ticket}: ${c.url}\n`);
          ctx.out(`Base branch: ${base ?? "(config default)"}\n`);
          ctx.out("Nothing is created yet: read the ticket through the Linear MCP server, then call vost new.\n");
        }
        return 0;
      }
      if (c.type === "file") {
        const content = await readFile(c.path, "utf8");
        const m = await create(ctx, { type: "file", ref: input.trim(), title: deriveTitle(content, c.path), content, ...(base ? { base } : {}) });
        return done(ctx, m, "design");
      }
      const m = await create(ctx, { type: "text", ref: "inline", title: deriveTitle(input, "request"), content: input, ...(base ? { base } : {}) });
      return done(ctx, m, "design");
    }

    const type = f.get("--type");
    const ref = f.get("--ref");
    const title = f.get("--title");
    if (typeof type !== "string" || typeof ref !== "string" || typeof title !== "string") throw usageError(`usage: ${USAGE}`);
    if (type !== "file" && type !== "text" && type !== "linear") throw usageError(`--type must be file, text or linear, not "${type}"`);
    const cf = f.get("--content-file");
    const content = typeof cf === "string" ? await readFileArg(cf, "the request content") : await ctx.stdin();
    if (content.trim() === "") throw usageError("the request content is empty: send it on stdin");
    const ticket = f.get("--ticket");
    const base = f.get("--base");
    const m = await create(ctx, {
      type,
      ref,
      title,
      content,
      ...(typeof ticket === "string" ? { ticket } : {}),
      ...(typeof base === "string" ? { base } : {}),
    });
    return done(ctx, m, "design");
  },
};
