import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { RunnerLock } from "./lock.js";

export type HookInput = {
  session_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown };
  cwd?: string;
};

export type Decision = { deny: false } | { deny: true; reason: string };

type Heredoc = { delim: string; quoted: boolean; strip: boolean };

/** Parses `<<[-]WORD` at `at` (line[at..] starts with `<<`, not `<<<`). Returns the tag and the index after it. */
function heredocTag(line: string, at: number): { tag: Heredoc; next: number } | null {
  let j = at + 2;
  const strip = line[j] === "-";
  if (strip) j++;
  while (line[j] === " " || line[j] === "\t") j++;
  let delim = "";
  let quoted = false;
  while (j < line.length && !/[\s;|&<>()]/.test(line[j]!)) {
    const c = line[j]!;
    if (c === "'" || c === '"') {
      quoted = true;
      const e = line.indexOf(c, j + 1);
      const end = e < 0 ? line.length : e;
      delim += line.slice(j + 1, end);
      j = end + 1;
    } else if (c === "\\") {
      quoted = true;
      delim += line[j + 1] ?? "";
      j += 2;
    } else {
      delim += c;
      j++;
    }
  }
  return delim === "" ? null : { tag: { delim, quoted, strip }, next: j };
}

/** Index just after the terminator line of a heredoc whose body starts at `start`. */
function bodyEnd(line: string, start: number, h: Heredoc): { bodyTo: number; after: number } {
  let pos = start;
  while (pos < line.length) {
    const nl = line.indexOf("\n", pos);
    const stop = nl < 0 ? line.length : nl;
    const text = line.slice(pos, stop);
    if ((h.strip ? text.replace(/^\t+/, "") : text) === h.delim) return { bodyTo: pos, after: Math.min(stop + 1, line.length) };
    pos = stop + 1;
  }
  return { bodyTo: line.length, after: line.length };
}

/** Command substitutions ($(...) and backticks) inside an unquoted heredoc body. */
function substitutions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if (body[i] === "$" && body[i + 1] === "(") {
      let level = 1;
      let j = i + 2;
      for (; j < body.length && level > 0; j++) {
        if (body[j] === "(") level++;
        else if (body[j] === ")") level--;
      }
      out.push(body.slice(i + 2, j - 1));
      i = j - 1;
    } else if (body[i] === "`") {
      const e = body.indexOf("`", i + 1);
      const stop = e < 0 ? body.length : e;
      out.push(body.slice(i + 1, stop));
      i = stop;
    }
  }
  return out;
}

const MAX_DEPTH = 5;

/**
 * Splits a shell command line into simple commands, each a list of words with
 * quotes removed. Understands quoting, `&& || ; | &` and newlines, `( )`,
 * `$(...)` and backticks (their content is returned as commands of their own).
 * It is a guard against mistakes, not a shell parser.
 */
export function simpleCommands(line: string, depth = 0): string[][] {
  const cmds: string[][] = [];
  if (depth > MAX_DEPTH) return cmds;
  let words: string[] = [];
  let cur = "";
  let inWord = false;

  const endWord = () => {
    if (inWord) words.push(cur);
    cur = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) cmds.push(words);
    words = [];
  };
  const sub = (inner: string) => cmds.push(...simpleCommands(inner, depth + 1));

  /** Index of the `)` closing a `$(` whose content starts at `from`. */
  const closeParen = (from: number): number => {
    let level = 1;
    const pending: Heredoc[] = [];
    for (let j = from; j < line.length; j++) {
      const c = line[j];
      if (c === "\n" && pending.length > 0) {
        let pos = j + 1;
        for (const h of pending.splice(0)) pos = bodyEnd(line, pos, h).after;
        j = pos - 1;
      } else if (c === "<" && line[j + 1] === "<" && line[j + 2] !== "<") {
        const t = heredocTag(line, j);
        if (t) {
          pending.push(t.tag);
          j = t.next - 1;
        } else j++;
      } else if (c === "\\") j++;
      else if (c === "'") {
        const e = line.indexOf("'", j + 1);
        if (e < 0) return line.length;
        j = e;
      } else if (c === "(") level++;
      else if (c === ")" && --level === 0) return j;
    }
    return line.length;
  };

  const heredocs: Heredoc[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "'") {
      const e = line.indexOf("'", i + 1);
      const end = e < 0 ? line.length : e;
      cur += line.slice(i + 1, end);
      inWord = true;
      i = end + 1;
    } else if (ch === '"') {
      inWord = true;
      i++;
      while (i < line.length && line[i] !== '"') {
        const c = line[i]!;
        if (c === "\\" && i + 1 < line.length) {
          cur += line[i + 1];
          i += 2;
        } else if (c === "$" && line[i + 1] === "(") {
          const end = closeParen(i + 2);
          sub(line.slice(i + 2, end));
          i = end + 1;
        } else if (c === "`") {
          const end = line.indexOf("`", i + 1);
          const stop = end < 0 ? line.length : end;
          sub(line.slice(i + 1, stop));
          i = stop + 1;
        } else {
          cur += c;
          i++;
        }
      }
      i++;
    } else if (ch === "\\") {
      if (line[i + 1] !== "\n" && i + 1 < line.length) {
        cur += line[i + 1];
        inWord = true;
      }
      i += 2;
    } else if (ch === "$" && line[i + 1] === "(") {
      const end = closeParen(i + 2);
      sub(line.slice(i + 2, end));
      i = end + 1;
    } else if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      const stop = end < 0 ? line.length : end;
      sub(line.slice(i + 1, stop));
      i = stop + 1;
    } else if (ch === "#" && !inWord) {
      while (i < line.length && line[i] !== "\n") i++;
    } else if (ch === " " || ch === "\t") {
      endWord();
      i++;
    } else if (ch === "<" && line[i + 1] === "<" && line[i + 2] === "<") {
      endWord();
      i += 3;
    } else if (ch === "<" && line[i + 1] === "<") {
      const t = heredocTag(line, i);
      if (t) {
        heredocs.push(t.tag);
        i = t.next;
      } else i += 2;
    } else if (ch === "\n") {
      endCommand();
      i++;
      let pos = i;
      for (const h of heredocs.splice(0)) {
        const { bodyTo, after } = bodyEnd(line, pos, h);
        if (!h.quoted) for (const inner of substitutions(line.slice(pos, bodyTo))) sub(inner);
        pos = after;
      }
      i = pos;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      endCommand();
      i++;
    } else {
      cur += ch;
      inWord = true;
      i++;
    }
  }
  endCommand();
  return cmds;
}

const WRAPPERS = new Set(["env", "command", "exec", "nohup", "nice", "time", "builtin", "sudo"]);
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "do", "while", "until"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const VOST_BINS = new Set(["vost", "vost.mjs"]);
const ENV_VALUE_FLAGS = new Set(["-u", "-C", "-S", "--unset", "--chdir"]);

/** Drops leading `VAR=value`, `env`, `command`, `exec`, ... so the real command comes first. */
function stripPrefix(words: string[]): string[] {
  let w = words;
  for (;;) {
    const head = w[0];
    if (head === undefined) return w;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || KEYWORDS.has(head)) {
      w = w.slice(1);
    } else if (WRAPPERS.has(basename(head))) {
      const isEnv = basename(head) === "env";
      w = w.slice(1);
      while (w[0]?.startsWith("-")) w = w.slice(isEnv && ENV_VALUE_FLAGS.has(w[0]) ? 2 : 1);
    } else {
      return w;
    }
  }
}

/** Positional arguments, skipping flags (and the values of the flags listed). */
function positionals(args: string[], valueFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valueFlags.has(a)) i++;
    else if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const GH_STACK_BLOCKED = new Set(["submit", "push", "sync", "merge"]);
const GH_PR_BLOCKED = new Set(["ready", "merge", "review", "create", "edit"]);
const GH_API_VALUE_FLAGS = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview", "--hostname"]);
const GH_API_FIELDS = new Set(["-f", "--raw-field", "-F", "--field"]);

/** `gh api ...` that writes: a non-GET method, fields or --input without a method (gh then uses POST), or a GraphQL mutation. */
function apiWrites(args: string[]): boolean {
  let method: string | null = null;
  let endpoint: string | null = null;
  let hasBody = false;
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const [flag, inline] = a.startsWith("--") && eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : /^-[XfFH]./.test(a) ? [a.slice(0, 2), a.slice(2)] : [a, null];
    if (GH_API_VALUE_FLAGS.has(flag)) {
      const v = inline ?? args[++i] ?? "";
      if (flag === "-X" || flag === "--method") method = v.toUpperCase();
      if (GH_API_FIELDS.has(flag) || flag === "--input") hasBody = true;
      if (GH_API_FIELDS.has(flag)) values.push(v);
    } else if (!a.startsWith("-") && endpoint === null) endpoint = a;
  }
  if (endpoint === "graphql") return values.some((v) => /\bmutation\b/i.test(v));
  if (method !== null) return method !== "GET";
  return hasBody;
}

type Found = { approve: boolean; publish: string[] };

function scan(line: string, found: Found, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  for (const raw of simpleCommands(line)) {
    const words = stripPrefix(raw);
    const head = words[0];
    if (head === undefined) continue;
    const cmd = basename(head);
    const args = words.slice(1);

    if (SHELLS.has(cmd) || cmd === "eval") {
      // bash -c "script" / eval "script": look inside
      if (cmd === "eval") scan(args.join(" "), found, depth + 1);
      else {
        const k = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
        if (k >= 0 && args[k + 1] !== undefined) scan(args[k + 1]!, found, depth + 1);
      }
    }

    // vost approve, "/path/bin/vost" approve, node dist/vost.mjs approve, sh bin/vost approve
    let vostArgs: string[] | null = null;
    if (VOST_BINS.has(cmd)) vostArgs = args;
    else if (cmd === "node" || SHELLS.has(cmd)) {
      const k = args.findIndex((a) => !a.startsWith("-"));
      if (k >= 0 && VOST_BINS.has(basename(args[k]!))) vostArgs = args.slice(k + 1);
    }
    if (vostArgs && positionals(vostArgs, new Set())[0] === "approve") found.approve = true;

    if (cmd === "git") {
      if (positionals(args, GIT_VALUE_FLAGS)[0] === "push") found.publish.push("git push");
    } else if (cmd === "gh") {
      const [group, sub] = positionals(args, GH_VALUE_FLAGS);
      if (group === "stack" && sub && GH_STACK_BLOCKED.has(sub)) found.publish.push(`gh stack ${sub}`);
      if (group === "pr" && sub && GH_PR_BLOCKED.has(sub)) found.publish.push(`gh pr ${sub}`);
      const k = args.indexOf("api");
      if (group === "api" && k >= 0 && apiWrites(args.slice(k + 1))) found.publish.push("gh api (a write)");
    }
  }
}

export const isFactoryAgent = (input: HookInput) => typeof input.agent_type === "string" && input.agent_type.startsWith("vost:");

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Files under .vost/ that only the CLI writes, in every session: job state, config, approvals, locks, markers. */
const CLI_ONLY = /(^|\/)(job\.json|config\.json|baseline\.json|runner\.lock|pending-protected\.json|events\.jsonl|action-failure\.json|restack\.json|approvals[^/]*|[^/]*\.lock)$/;

/** What a factory agent may write under .vost/: the ledger, its slice folder, reviewer results and reports, feedback results, tmp/. */
const AGENT_ALLOWED = [
  /^tmp\//,
  /^jobs\/[^/]+\/ledger\.md$/,
  /^jobs\/[^/]+\/slices\/\d+\/(?!finish-failures$|fix-failures$|task-\d+-brief\.md$|gate-\d+\.(json|log)$|setup\.log$)[^/]+$/,
  /^jobs\/[^/]+\/slices\/\d+\/.+\/.+$/,
  /^jobs\/[^/]+\/reviews\/(feedback-\d+\/)?round-\d+\/reviewer-(code|security|ui)\.(json|md)$/,
  /^jobs\/[^/]+\/feedback-\d+\.(json|report\.md)$/,
];

/** The path inside .vost/ (with "/" separators) of a file a tool writes, or null when it is not under .vost/. */
function vostRelative(file: string, cwd: string | undefined, vostDir: string | null): string | null {
  const abs = isAbsolute(file) ? resolve(file) : resolve(cwd ?? "/", file);
  if (vostDir !== null) {
    const rel = relative(vostDir, abs);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : null;
  }
  // outside a known project: recognise a .vost folder by its name
  const parts = abs.split(sep);
  const i = parts.indexOf(".vost");
  return i >= 0 && i < parts.length - 1 ? parts.slice(i + 1).join("/") : null;
}

/** SPEC section 11 for the file tools: CLI-owned state under .vost/ is never written by the model. */
function decideFile(input: HookInput, vostDir: string | null): Decision {
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof target !== "string" || target === "") return { deny: false };
  const rel = vostRelative(target, input.cwd, vostDir);
  if (rel === null) return { deny: false };
  if (CLI_ONLY.test(rel)) {
    return { deny: true, reason: `.vost/${rel} is written only by the vost CLI. Use the vost commands (or ask the user) instead of editing it.` };
  }
  if (isFactoryAgent(input) && !AGENT_ALLOWED.some((r) => r.test(rel))) {
    return { deny: true, reason: `A factory agent may not write .vost/${rel}. Write only the files your prompt names (ledger, slice folder, result and report files).` };
  }
  return { deny: false };
}

/** SPEC section 11. `lock` is the live runner.lock of the project, if any; `vostDir` is the project's .vost folder. */
export function decide(input: HookInput, lock: RunnerLock | null, vostDir: string | null = null): Decision {
  if (typeof input.tool_name === "string" && FILE_TOOLS.has(input.tool_name)) return decideFile(input, vostDir);
  if (input.tool_name !== "Bash") return { deny: false };
  const command = input.tool_input?.command;
  if (typeof command !== "string") return { deny: false };

  const found: Found = { approve: false, publish: [] };
  scan(command, found);

  if (found.approve) {
    return {
      deny: true,
      reason: "`vost approve` is only run by the user through /vost:approve. Ask the user to run /vost:approve; never approve a job yourself.",
    };
  }
  const holdsLock = lock !== null && input.session_id !== undefined && input.session_id === lock.sessionId;
  if (found.publish.length > 0 && (isFactoryAgent(input) || holdsLock)) {
    return {
      deny: true,
      reason: `\`${found.publish[0]}\` is not allowed in a factory session. The vost CLI publishes after the gate; merging and marking PRs ready are done by the user.`,
    };
  }
  return { deny: false };
}
