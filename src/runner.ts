import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { blocked, refused, usageError } from "./errors.js";
import { lockHolderAlive, parseRunnerLock, runnerLockPath, withLock, type RunnerLock } from "./lock.js";
import type { Project } from "./paths.js";
import { realProcesses, type ProcessTable } from "./procs.js";
import { writeFileAtomic } from "./job/store.js";

export type { RunnerLock };

export type RunnerOpts = {
  procs?: ProcessTable;
  /** Use the CLI's parent process when no `claude` ancestor is found (spike S6 fallback). */
  force?: boolean;
  now?: () => Date;
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

async function holder(project: Project): Promise<RunnerLock | null> {
  const text = await readFile(runnerLockPath(project), "utf8").catch(() => null);
  return text === null ? null : parseRunnerLock(text);
}

/**
 * Takes `.vost/runner.lock` for this session. The recorded pid is the nearest `claude` ancestor
 * process, stored with its start time. The same session can take it again; a second live session
 * is refused; a lock whose process is gone (or was reused by another process) is replaced.
 */
export async function acquireRunner(project: Project, sessionId: string, opts: RunnerOpts = {}): Promise<RunnerLock> {
  if (!SESSION_ID.test(sessionId)) throw usageError(`invalid session id "${sessionId}"`);
  const procs = opts.procs ?? realProcesses;
  let me = await procs.claudeAncestor();
  if (me === null) {
    if (!opts.force) {
      throw blocked("no `claude` process found above this command, so the runner lock cannot name its holder; run it from a Claude Code session, or pass --force to use the parent process");
    }
    const start = await procs.startTime(process.ppid);
    if (start === null) throw blocked(`cannot read the start time of the parent process ${process.ppid}`);
    me = { pid: process.ppid, start };
  }
  const mine = me;
  await mkdir(project.vostDir, { recursive: true });
  return withLock(join(project.vostDir, "runner.guard"), async () => {
    const current = await holder(project);
    if (current && current.sessionId !== sessionId && (await lockHolderAlive(current, procs))) {
      throw refused(`another /vost:run is active in this project: session ${current.sessionId}, process ${current.pid}, started ${current.startedAt}`);
    }
    const lock: RunnerLock = {
      pid: mine.pid,
      sessionId,
      startedAt: current && current.sessionId === sessionId ? current.startedAt : (opts.now?.() ?? new Date()).toISOString(),
      processStart: mine.start,
    };
    await writeFileAtomic(runnerLockPath(project), `${JSON.stringify(lock, null, 2)}\n`);
    return lock;
  });
}

/** Releases the lock held by `sessionId`. Returns false when nobody held it. A live lock of another session is refused. */
export async function releaseRunner(project: Project, sessionId: string, opts: RunnerOpts = {}): Promise<boolean> {
  const procs = opts.procs ?? realProcesses;
  await mkdir(project.vostDir, { recursive: true });
  return withLock(join(project.vostDir, "runner.guard"), async () => {
    const current = await holder(project);
    if (current === null) return false;
    if (current.sessionId !== sessionId && (await lockHolderAlive(current, procs))) {
      throw refused(`the runner lock belongs to session ${current.sessionId} (process ${current.pid}), not to this session`);
    }
    const moved = `${runnerLockPath(project)}.released`;
    await rename(runnerLockPath(project), moved).catch(() => {});
    await rm(moved, { force: true });
    return true;
  });
}
