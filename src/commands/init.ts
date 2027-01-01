import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Command } from "../cli.js";
import { parseConfig } from "../config.js";
import { detectChecks } from "../detect.js";
import { refused, usageError } from "../errors.js";
import { gitOut } from "../git.js";
import { readFileArg } from "./common.js";
import { findProject, type Project } from "../paths.js";

async function detectBase(root: string): Promise<string> {
  const head = await gitOut(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head?.startsWith("origin/")) return head.slice("origin/".length);
  return (await gitOut(root, ["symbolic-ref", "--short", "HEAD"])) ?? "main";
}

/** Adds `.vost/` to .git/info/exclude unless it is already listed. */
async function ensureExcluded(project: Project): Promise<void> {
  const rel = await gitOut(project.root, ["rev-parse", "--git-path", "info/exclude"]);
  if (!rel) throw refused("cannot locate .git/info/exclude");
  const file = isAbsolute(rel) ? rel : resolve(project.root, rel);
  const current = await readFile(file, "utf8").catch(() => "");
  if (current.split(/\r?\n/).some((l) => l.trim() === ".vost/")) return;
  await mkdir(join(file, ".."), { recursive: true });
  await appendFile(file, `${current === "" || current.endsWith("\n") ? "" : "\n"}.vost/\n`);
}

/** `local` when the remote is missing or is not on github.com: the GitHub flow cannot work there. */
export async function suggestPublish(root: string, remote = "origin"): Promise<{ suggested: "github" | "local"; reason: string }> {
  const url = await gitOut(root, ["remote", "get-url", remote]);
  if (!url) return { suggested: "local", reason: `the repository has no remote called ${remote}, so there is nowhere to push or open PRs` };
  if (!/^(?:https?:\/\/(?:[^/@]*@)?|ssh:\/\/(?:[^/@]*@)?|[^/@\s]*@)github\.com[/:]/i.test(url.trim())) return { suggested: "local", reason: `the remote ${remote} (${url.trim()}) is not on github.com, and PRs need GitHub` };
  return { suggested: "github", reason: `the remote ${remote} is on github.com` };
}

export const initCommand: Command = {
  usage: "--detect | --from - | --from-file <path>   detect check commands, or create .vost/config.json from JSON",
  async run(args, ctx) {
    const project = await findProject(ctx.cwd);

    if (args.includes("--detect")) {
      const d = await detectChecks(project.root);
      ctx.out(`${JSON.stringify({ base: await detectBase(project.root), ...d, publish: await suggestPublish(project.root) }, null, 2)}\n`);
      return 0;
    }

    const i = args.indexOf("--from");
    const fi = args.indexOf("--from-file");
    const from = fi >= 0 ? args[fi + 1] : undefined;
    if ((i < 0 || args[i + 1] !== "-") && !from) {
      throw usageError("usage: vost init --detect | vost init --from - (JSON on stdin) | vost init --from-file <path>");
    }

    let raw: unknown;
    try {
      raw = JSON.parse(from ? await readFileArg(from, "the config") : await ctx.stdin());
    } catch (e) {
      throw usageError(`stdin is not valid JSON: ${(e as Error).message}`);
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw usageError("stdin must be a JSON object");
    const input = raw as Record<string, unknown>;
    const config = parseConfig(
      { schemaVersion: 1, base: await detectBase(project.root), ...input },
      "init input",
    );

    const file = join(project.vostDir, "config.json");
    await mkdir(project.jobsDir, { recursive: true });
    await ensureExcluded(project);
    try {
      await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw refused(`${file} already exists; edit it by hand, init never overwrites it`);
      }
      throw e;
    }
    ctx.err(`vost: wrote ${file}\n`);
    if (ctx.json) ctx.out(`${JSON.stringify({ config: file })}\n`);
    return 0;
  },
};
