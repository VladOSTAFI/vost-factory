import picomatch from "picomatch";
import type { Config } from "./config.js";
import { refused } from "./errors.js";
import { run } from "./exec.js";
import type { Job } from "./job/schema.js";
import type { Project } from "./paths.js";
import { openSlices, type ReviewerName } from "./reviews.js";

/** The same shape `reviewRules` has in the config (validated there: needs paths or pattern, pattern compiles). */
export type Rule = { name: string; paths?: string[]; pattern?: string };

/** The added lines of each changed file (`git diff -U0`). A deleted file has no entry. */
export type DiffFacts = { files: { path: string; added: string[] }[] };

const pathRule = (name: string, ...paths: string[]): Rule => ({ name, paths });
const words = (...ws: string[]) => ws.map((w): Rule => pathRule(`path ${w}`, `**/*${w}*`, `**/*${w}*/**`));
const line = (name: string, pattern: string): Rule => ({ name, pattern });

/** Built-in rules. Path globs match without regard to case; patterns run on each added line on its own. */
export const BUILTIN_RULES: { security: Rule[]; ui: Rule[] } = {
  security: [
    ...words("auth", "login", "session", "permission", "middleware", "secrets"),
    pathRule("path acl", "**/acl", "**/acl/**", "**/acl.*", "**/*[-_.]acl", "**/*[-_.]acl.*", "**/*[-_.]acl/**"),
    pathRule("path *.sql", "**/*.sql"),
    pathRule("path migrations/", "**/migrations/**"),
    pathRule("path .env*", "**/.env*"),
    line("redirect(", String.raw`\bredirect\(`),
    line("res.redirect", String.raw`\bres\.redirect\b`),
    line("location.href", String.raw`\blocation\.href\b`),
    line("window.location", String.raw`\bwindow\.location\b`),
    line("new URL( with a request value", String.raw`new URL\([^)]*\b(?:req|request|params|query|body)\b`),
    line("postMessage", String.raw`\bpostMessage\b`),
    line('addEventListener("message"', String.raw`addEventListener\(\s*["'\x60]message["'\x60]`),
    line("document.cookie", String.raw`\bdocument\.cookie\b`),
    line("Set-Cookie", "[Ss]et-[Cc]ookie"),
    line("cookie", "[Cc]ookie"),
    line("jwt", String.raw`\b[Jj][Ww][Tt]\b|jsonwebtoken`),
    line("bcrypt", "bcrypt"),
    line("crypto", String.raw`\bcrypto\b`),
    line("SQL in a string", String.raw`\b(?:SELECT|select)\s+\S.{0,200}?\s(?:FROM|from)\s|\b(?:INSERT|insert)\s+(?:INTO|into)\s|\b(?:DELETE|delete)\s+(?:FROM|from)\s|\b(?:UPDATE|update)\s+\S+\s+(?:SET|set)\s`),
    line("exec(/spawn(", String.raw`\b(?:exec|execSync|spawn|spawnSync)\(`),
    line("path.join( with req.", String.raw`path\.join\([^)]*\breq\.`),
    line("readFile( with a request value", String.raw`readFile(?:Sync)?\([^)]*\b(?:req|request)\b`),
    line("dangerouslySetInnerHTML", "dangerouslySetInnerHTML"),
    line("innerHTML", String.raw`\binnerHTML\b`),
    line("eval(", String.raw`\beval\(`),
    line("secret-like token", String.raw`\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9]{20,}|\b(?:[Aa]pi[_-]?[Kk]ey|[Ss]ecret|[Tt]oken|[Pp]assword)["']?\s*[:=]\s*["'][A-Za-z0-9_\-/+=]{16,}["']`),
  ],
  ui: [
    ...["tsx", "jsx", "vue", "svelte", "css", "scss", "html"].map((e) => pathRule(`path *.${e}`, `**/*.${e}`)),
    pathRule("path templates/", "**/templates/**"),
    pathRule("path components/", "**/components/**"),
  ],
};

/** A long line is matched in overlapping windows, so no pattern can run for long on a minified file and no keyword is missed. */
const WINDOW = 5000;
const STEP = 4000;
function lineMatches(re: RegExp, l: string): boolean {
  if (l.length <= WINDOW) return re.test(l);
  for (let i = 0; i < l.length; i += STEP) if (re.test(l.slice(i, i + WINDOW))) return true;
  return false;
}

/** `git diff -U0` from the parent of the lowest open slice to the head of the top open slice, per file. */
export async function stackDiff(project: Project, job: Job): Promise<DiffFacts> {
  const open = openSlices(job);
  const from = open[0]?.parentCommit;
  const to = open[open.length - 1]?.headCommit;
  if (!from || !to) return { files: [] };
  const r = await run("git", ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", from, to], { cwd: project.root, timeoutMs: 60_000 });
  if (r.code !== 0) throw refused(`cannot compute the diff of the stack (${from.slice(0, 8)}..${to.slice(0, 8)}): ${r.stderr.trim() || "git failed"}`);
  return parseDiff(r.stdout);
}

/** `git diff -U0` between two commits (the top head of the previous review and of this one), per file. */
export async function fixDiff(project: Project, job: Job, previousTop: string): Promise<DiffFacts> {
  const to = openSlices(job).at(-1)?.headCommit;
  if (!to) return { files: [] };
  const r = await run("git", ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", previousTop, to], { cwd: project.root, timeoutMs: 60_000 });
  if (r.code !== 0) throw refused(`cannot compute the fix diff (${previousTop.slice(0, 8)}..${to.slice(0, 8)}): ${r.stderr.trim() || "git failed"}`);
  return parseDiff(r.stdout);
}

/** Added plus removed lines of the stack (`git diff --numstat`); a binary file counts as 0. */
export async function stackChangedLines(project: Project, job: Job): Promise<number> {
  const open = openSlices(job);
  const from = open[0]?.parentCommit;
  const to = open[open.length - 1]?.headCommit;
  if (!from || !to) return 0;
  const r = await run("git", ["diff", "--numstat", "--no-ext-diff", "--no-renames", from, to], { cwd: project.root, timeoutMs: 60_000 });
  if (r.code !== 0) throw refused(`cannot count the changed lines of the stack (${from.slice(0, 8)}..${to.slice(0, 8)}): ${r.stderr.trim() || "git failed"}`);
  return r.stdout.split("\n").reduce((sum, l) => {
    const [a, d] = l.split("\t");
    return sum + (Number(a) || 0) + (Number(d) || 0);
  }, 0);
}

const SIMPLE_ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };

/** Reads a git C-quoted string ("...") from the start of `s`: its decoded text and the index after the closing quote, or null. */
function readQuoted(s: string): { text: string; end: number } | null {
  if (!s.startsWith('"')) return null;
  const bytes: number[] = [];
  let i = 1;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '"') return { text: Buffer.from(bytes).toString("utf8"), end: i + 1 };
    if (c === "\\") {
      const next = s[i + 1] ?? "";
      const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4));
      if (oct) {
        bytes.push(parseInt(oct[0], 8) & 0xff);
        i += 1 + oct[0].length;
        continue;
      }
      const simple = SIMPLE_ESCAPES[next];
      if (simple !== undefined) {
        bytes.push(simple);
        i += 2;
        continue;
      }
      bytes.push(92);
      i += 1;
      continue;
    }
    bytes.push(...Buffer.from(c, "utf8"));
    i += 1;
  }
  return null;
}

/** Decodes a path that git C-quoted ("a/we\"ird.ts", octal \NNN bytes as UTF-8); a path that is not quoted comes back unchanged. */
export function unquoteGitPath(s: string): string {
  const q = readQuoted(s);
  return q && q.end === s.length ? q.text : s;
}

/** The path of a `--- ` / `+++ ` line's operand, without its a/ or b/ prefix; null for /dev/null or a line that is no path. */
function operandPath(operand: string, prefix: "a/" | "b/"): string | null {
  const p = unquoteGitPath(operand);
  return p.startsWith(prefix) ? p.slice(2) : null;
}

/** Every changed path gets an entry (deleted, binary, renamed: the old path too, since the diff runs with --no-renames). */
export function parseDiff(text: string): DiffFacts {
  const files: DiffFacts["files"] = [];
  let current: DiffFacts["files"][number] | null = null;
  let inHunk = false;
  for (const l of text.split("\n")) {
    if (l.startsWith("diff --git ")) {
      inHunk = false;
      // "a/<p> b/<p>" (no renames): the path is the same on both sides, even when it holds spaces; git C-quotes both sides when the path needs it
      const rest = l.slice("diff --git ".length);
      const q = readQuoted(rest);
      const n = (rest.length - 5) / 2;
      const path = q ? (q.text.startsWith("a/") ? q.text.slice(2) : null) : Number.isInteger(n) && n > 0 ? rest.slice(2, 2 + n) : null;
      current = path ? { path, added: [] } : null;
      if (current) files.push(current);
    } else if (!inHunk && current === null && (l.startsWith("+++ ") || l.startsWith("--- "))) {
      // the header could not be read: take the path from the ---/+++ lines (a deleted file only has the --- path)
      const path = operandPath(l.slice(4), l.startsWith("+++ ") ? "b/" : "a/");
      if (path) {
        current = { path, added: [] };
        files.push(current);
      }
    } else if (l.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && current && l.startsWith("+")) {
      current.added.push(l.slice(1));
    }
  }
  return { files };
}

const compiled = new Map<string, RegExp>();
const regexOf = (pattern: string) => {
  let re = compiled.get(pattern);
  if (!re) compiled.set(pattern, (re = new RegExp(pattern)));
  return re;
};

/** Reasons `diff: <rule name> in <path>`: one per rule and file. The pattern runs on each added line, never on the whole diff. */
export function matchRules(diff: DiffFacts, rules: Rule[]): string[] {
  const reasons: string[] = [];
  for (const rule of rules) {
    const inPath = rule.paths ? picomatch(rule.paths, { dot: true, nocase: true }) : null;
    const re = rule.pattern !== undefined ? regexOf(rule.pattern) : null;
    for (const f of diff.files) {
      if (inPath && !inPath(f.path)) continue;
      if (re && !f.added.some((l) => lineMatches(re, l))) continue;
      reasons.push(`diff: ${rule.name} in ${f.path}`);
    }
  }
  return reasons;
}

/** The code reviewer always; security and ui from the plan's marks (any slice) and from the rules on the diff. */
export function chooseReviewers(job: Job, diff: DiffFacts, config: Config): { name: ReviewerName; reasons: string[] }[] {
  const chosen: { name: ReviewerName; reasons: string[] }[] = [{ name: "reviewer-code", reasons: ["always"] }];
  const surfaces: { surface: "security" | "ui"; name: ReviewerName }[] = [
    { surface: "security", name: "reviewer-security" },
    { surface: "ui", name: "reviewer-ui" },
  ];
  for (const { surface, name } of surfaces) {
    const reasons = [
      ...job.slices.filter((s) => s.surfaces.includes(surface)).map((s) => `plan marks ${surface} on slice ${s.n}`),
      ...matchRules(diff, [...BUILTIN_RULES[surface], ...(config.reviewRules[surface] ?? [])]),
    ];
    if (reasons.length > 0) chosen.push({ name, reasons });
  }
  return chosen;
}

const REVIEWER_ORDER: ReviewerName[] = ["reviewer-code", "reviewer-security", "reviewer-ui"];

/**
 * Round >= 2 of a review cycle: the set never shrinks. Every reviewer of the previous round that this round's selection
 * left out is kept (reason `kept from round <k>`), so a reviewer whose matching lines the fix removed still checks
 * the fix. Round 1 of a cycle (including round 1 after feedback) starts fresh: `previous` is ignored.
 */
export function keepReviewers(
  chosen: { name: ReviewerName; reasons: string[] }[],
  previous: { name: ReviewerName }[] | null,
  round: number,
): { name: ReviewerName; reasons: string[] }[] {
  if (round < 2 || previous === null) return chosen;
  const out = [...chosen];
  for (const p of previous) {
    if (!out.some((c) => c.name === p.name)) out.push({ name: p.name, reasons: [`kept from round ${round - 1}`] });
  }
  return out.sort((a, b) => REVIEWER_ORDER.indexOf(a.name) - REVIEWER_ORDER.indexOf(b.name));
}
