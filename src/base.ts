import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { blocked } from "./errors.js";
import { run } from "./exec.js";
import { gitOut } from "./git.js";
import type { Project } from "./paths.js";

const SETUP_TIMEOUT_MS = 900_000;

export async function git(project: Project, args: string[], cwd = project.root) {
  return run("git", args, { cwd, timeoutMs: 120_000 });
}

export const failText = (r: { stderr: string; spawnError?: string }) => (r.stderr || r.spawnError || "git failed").trim();

/** Fetches the base and returns the commit slice 1 starts from: `<remote>/<base>`, or the local base when there is no remote. */
export async function baseCommit(project: Project, remote: string, base: string): Promise<string> {
  const remotes = (await git(project, ["remote"])).stdout.split(/\r?\n/);
  if (remotes.includes(remote)) {
    const f = await git(project, ["fetch", "--quiet", remote, base]);
    if (f.code !== 0) throw blocked(`cannot fetch ${remote}/${base}: ${failText(f)}`);
    const sha = await gitOut(project.root, ["rev-parse", "--verify", `refs/remotes/${remote}/${base}^{commit}`]);
    if (sha) return sha;
  }
  const local = await gitOut(project.root, ["rev-parse", "--verify", `refs/heads/${base}^{commit}`]);
  if (!local) throw blocked(`base branch ${base} not found locally or on ${remote}`);
  return local;
}

/** Runs the configured setup commands in `cwd`, logging to `logPath`. Returns the failing command or null. */
export async function runSetup(commands: string[], cwd: string, logPath: string): Promise<string | null> {
  await mkdir(dirname(logPath), { recursive: true });
  await writeFile(logPath, "");
  for (const cmd of commands) {
    const r = await run("/bin/sh", ["-c", cmd], { cwd, timeoutMs: SETUP_TIMEOUT_MS });
    const note = r.spawnError ? `spawn error: ${r.spawnError}` : r.timedOut ? "timed out" : `exit ${r.code}`;
    await appendFile(logPath, `=== setup: ${cmd}\n${r.stdout}${r.stderr}=== ${note}\n\n`);
    if (r.code !== 0) return `${cmd} (${note})`;
  }
  return null;
}

