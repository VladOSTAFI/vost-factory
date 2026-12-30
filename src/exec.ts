import { spawn } from "node:child_process";

export type RunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
};

export type RunOpts = { cwd: string; input?: string; timeoutMs?: number; env?: Record<string, string> };

export type Runner = (cmd: string, args: string[], opts: RunOpts) => Promise<RunResult>;

/**
 * Runs a program with an argument array: no shell, no TTY. On timeout the whole
 * process group is killed so grandchildren do not outlive the check.
 */
export const run: Runner = (cmd, args, opts) =>
  new Promise<RunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (r: Omit<RunResult, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, timedOut, ...r });
    };

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...opts.env },
    });

    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => finish({ code: null, spawnError: e.message }));
    child.on("close", (code) => finish({ code }));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");

    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
        // Do not wait forever for pipes held open by orphaned grandchildren.
        setTimeout(() => finish({ code: null }), 500).unref();
      }, opts.timeoutMs);
    }
  });

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
