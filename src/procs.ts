import { basename } from "node:path";
import { run } from "./exec.js";

/** What the runner lock needs to know about processes. Injectable so tests need no real `claude`. */
export type ProcessTable = {
  /** The nearest ancestor whose argv0 basename is `claude` (spike S6), with its start time. */
  claudeAncestor(): Promise<{ pid: number; start: string } | null>;
  /** Start time of a process (`ps -o lstart=`), or null when it is gone. */
  startTime(pid: number): Promise<string | null>;
};

async function ps(field: string, pid: number): Promise<string | null> {
  const r = await run("ps", ["-o", field, "-p", String(pid)], { cwd: process.cwd(), timeoutMs: 5_000 });
  const text = r.stdout.trim();
  return r.code === 0 && text !== "" ? text : null;
}

/** Walks up from this process. The depth differs by call path, so it never counts levels. */
export const realProcesses: ProcessTable = {
  async startTime(pid) {
    return ps("lstart=", pid);
  },
  async claudeAncestor() {
    let pid = process.ppid;
    for (let depth = 0; depth < 32 && pid > 1; depth++) {
      const args = await ps("args=", pid);
      if (args === null) return null;
      if (basename(args.split(/\s+/)[0]!) === "claude") {
        const start = await ps("lstart=", pid);
        return start === null ? null : { pid, start };
      }
      const parent = Number.parseInt((await ps("ppid=", pid)) ?? "", 10);
      if (!Number.isInteger(parent) || parent <= 1) return null;
      pid = parent;
    }
    return null;
  },
};
