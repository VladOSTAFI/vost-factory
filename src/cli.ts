import { trackAction } from "./actionFailures.js";
import { VostError, EXIT } from "./errors.js";
import { run as realRun, type Runner } from "./exec.js";
import plugin from "../.claude-plugin/plugin.json" with { type: "json" };
import { costCommand } from "./commands/cost.js";
import { dashboardCommand } from "./commands/dashboard.js";
import { doctorCommand } from "./commands/doctor.js";
import { initCommand } from "./commands/init.js";
import { newCommand } from "./commands/new.js";
import { answerCommand } from "./commands/answer.js";
import { approveCommand } from "./commands/approve.js";
import { cancelCommand } from "./commands/cancel.js";
import { feedbackCommand } from "./commands/feedback.js";
import { feedbackDoneCommand } from "./commands/feedback-done.js";
import { fixDoneCommand } from "./commands/fix-done.js";
import { gateCommand } from "./commands/gate.js";
import { hookCommand } from "./commands/hook.js";
import { nextCommand } from "./commands/next.js";
import { prepareCommand } from "./commands/prepare.js";
import { publishCommand } from "./commands/publish.js";
import { restackCommand } from "./commands/restack.js";
import { reviewDoneCommand } from "./commands/review-done.js";
import { reviewStartCommand } from "./commands/review-start.js";
import { reviseCommand } from "./commands/revise.js";
import { runnerStartCommand } from "./commands/runner-start.js";
import { runnerStopCommand } from "./commands/runner-stop.js";
import { sliceDoneCommand } from "./commands/slice-done.js";
import { startCommand } from "./commands/start.js";
import { statusCommand } from "./commands/status.js";
import { submitCommand } from "./commands/submit.js";

export type Ctx = {
  cwd: string;
  json: boolean;
  out(s: string): void;
  err(s: string): void;
  stdin(): Promise<string>;
  run: Runner;
};

export type Command = { usage: string; run(args: string[], ctx: Ctx): Promise<number> };

export const commands: Record<string, Command> = {
  init: initCommand,
  doctor: doctorCommand,
  new: newCommand,
  submit: submitCommand,
  approve: approveCommand,
  revise: reviseCommand,
  answer: answerCommand,
  cancel: cancelCommand,
  status: statusCommand,
  cost: costCommand,
  dashboard: dashboardCommand,
  prepare: prepareCommand,
  gate: gateCommand,
  hook: hookCommand,
  next: nextCommand,
  start: startCommand,
  "slice-done": sliceDoneCommand,
  restack: restackCommand,
  "fix-done": fixDoneCommand,
  feedback: feedbackCommand,
  "feedback-done": feedbackDoneCommand,
  "review-start": reviewStartCommand,
  "review-done": reviewDoneCommand,
  publish: publishCommand,
  "runner-start": runnerStartCommand,
  "runner-stop": runnerStopCommand,
};

export function usageText(): string {
  const lines = Object.entries(commands).map(([name, c]) => `  vost ${name.padEnd(13)} ${c.usage}`);
  return [
    "Usage: vost <command> [options]",
    "",
    "Commands:",
    ...lines,
    "",
    "Options:",
    "  --json       machine-readable output on stdout",
    "  --version    print the version",
    "",
  ].join("\n");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(argv: string[], overrides: Partial<Ctx> = {}): Promise<number> {
  const ctx: Ctx = {
    cwd: process.cwd(),
    json: false,
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
    stdin: readStdin,
    run: realRun,
    ...overrides,
  };

  const args = argv.filter((a) => a !== "--json");
  ctx.json = args.length !== argv.length;
  const [name, ...rest] = args;

  if (name === "--version" || name === "-v") {
    ctx.out(`${plugin.version}\n`);
    return EXIT.ok;
  }
  if (name === "--help" || name === "-h" || name === "help") {
    ctx.err(usageText());
    return EXIT.ok;
  }
  const command = name === undefined ? undefined : Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    ctx.err(name === undefined ? "vost: missing command\n\n" : `vost: unknown command "${name}"\n\n`);
    ctx.err(usageText());
    return EXIT.usage;
  }
  let code: number;
  let message = "";
  try {
    code = await command.run(rest, ctx);
  } catch (e) {
    if (e instanceof VostError) {
      message = e.message;
      ctx.err(`vost: ${e.message}\n`);
      code = e.exitCode;
    } else {
      message = `internal error: ${e instanceof Error ? e.message : String(e)}`;
      ctx.err(`vost: ${message}\n`);
      code = EXIT.blocked;
    }
  }
  // a runner action that fails twice in a row blocks its job instead of being handed out forever
  return trackAction(ctx.cwd, name!, rest, code, message, ctx.err);
}
