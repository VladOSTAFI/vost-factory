import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, link } from "node:fs/promises";
import { dirname, join } from "node:path";
import { blocked } from "./errors.js";
import type { Project } from "./paths.js";
import { realProcesses, type ProcessTable } from "./procs.js";

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type LockOpts = { timeoutMs?: number; pollMs?: number };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Content of a lock file: the holder's pid on the first line, or null when unreadable or not yet written. */
async function holderPid(file: string): Promise<number | null> {
  const text = await readFile(file, "utf8").catch(() => "");
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Removes a lock whose holder is gone, without ever deleting a lock somebody else just took. */
async function breakStale(file: string, observed: number | null): Promise<void> {
  const moved = `${file}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(file, moved);
  } catch {
    return; // somebody else already removed it
  }
  const pid = await holderPid(moved);
  if (pid !== observed && pid !== null && isPidAlive(pid)) {
    // we moved a live lock that replaced the stale one; put it back if the slot is still free
    await link(moved, file).catch(() => {});
  }
  await unlink(moved).catch(() => {});
}

async function tryAcquire(file: string): Promise<boolean> {
  try {
    const fh = await open(file, "wx");
    await fh.writeFile(`${process.pid}\n`);
    await fh.close();
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/**
 * Runs `fn` while holding an exclusive lock file (O_EXCL). A lock whose pid is no
 * longer running is stale and is taken over. Waits up to `timeoutMs`.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const { timeoutMs = 10_000, pollMs = 25 } = opts;
  await mkdir(dirname(file), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await tryAcquire(file)) break;
    const pid = await holderPid(file);
    if (pid === null) {
      // empty file: its writer is mid-write, or crashed before writing
      const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > 5_000) await breakStale(file, null);
    } else if (!isPidAlive(pid)) {
      await breakStale(file, pid);
      continue;
    }
    if (Date.now() >= deadline) {
      throw blocked(`could not take lock ${file}: held by pid ${pid ?? "unknown"}`);
    }
    await sleep(pollMs);
  }
  try {
    return await fn();
  } finally {
    await unlink(file).catch(() => {});
  }
}

/**
 * `.vost/runner.lock`: written by `vost runner-start`; read by the protection hook.
 * `processStart` is the holder's `ps -o lstart=` value, so a reused pid is not mistaken for it.
 */
export type RunnerLock = { pid: number; sessionId: string; startedAt: string; processStart?: string };

export const runnerLockPath = (project: Project) => join(project.vostDir, "runner.lock");

export function parseRunnerLock(text: string): RunnerLock | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.pid !== "number" || typeof r.sessionId !== "string" || typeof r.startedAt !== "string") return null;
    return { pid: r.pid, sessionId: r.sessionId, startedAt: r.startedAt, ...(typeof r.processStart === "string" ? { processStart: r.processStart } : {}) };
  } catch {
    return null;
  }
}

/** True while the lock's process is running (and, when its start time is recorded, is the same process). */
export async function lockHolderAlive(lock: RunnerLock, procs: ProcessTable = realProcesses): Promise<boolean> {
  if (!isPidAlive(lock.pid)) return false;
  if (lock.processStart === undefined) return true;
  // ps failing (null) must not free the lock: only a different start time means the pid was reused
  const start = await procs.startTime(lock.pid);
  return start === null || start === lock.processStart;
}

/** Returns the runner lock if present, well-formed and its process is still running. */
export async function readRunnerLock(project: Project, procs: ProcessTable = realProcesses): Promise<RunnerLock | null> {
  const text = await readFile(runnerLockPath(project), "utf8").catch(() => null);
  const lock = text === null ? null : parseRunnerLock(text);
  return lock && (await lockHolderAlive(lock, procs)) ? lock : null;
}
