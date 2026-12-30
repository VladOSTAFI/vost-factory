import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { refused } from "./errors.js";
import { gitOut } from "./git.js";

export type Project = { root: string; vostDir: string; jobsDir: string; name: string };

/**
 * Finds the main checkout of the project containing `cwd`. The root is resolved
 * through the git common dir, so a linked worktree maps to the main project.
 */
export async function findProject(cwd: string): Promise<Project> {
  const common = await gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) throw refused(`not inside a git repository: ${cwd}`);
  const gitDir = realpathSync(common);
  if (basename(gitDir) !== ".git") throw refused(`bare repositories are not supported: ${gitDir}`);
  const root = dirname(gitDir);
  const vostDir = join(root, ".vost");
  return { root, vostDir, jobsDir: join(vostDir, "jobs"), name: basename(root) };
}
