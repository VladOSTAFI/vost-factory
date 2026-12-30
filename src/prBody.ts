import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gitOut } from "./git.js";
import type { Job, Slice } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";
import { worktreePath } from "./worktrees.js";

const ZWJ = "‍";

/** `ENG-123: CSV serializer`, or only the slice title when the job has no ticket. The job ID never appears. */
export function prTitle(project: Project, job: Job, slice: Slice): string {
  const title = scrub(project, job, slice.title.replace(/\s+/g, " ").trim());
  return job.source.ticket ? `${job.source.ticket}: ${title}` : title;
}

/** `@name` becomes `@<zero-width joiner>name`, which GitHub does not turn into a mention (nor does it notify anyone). */
export const escapeMentions = (text: string) => text.replace(/@(?=[A-Za-z0-9_])/g, `@${ZWJ}`);

/**
 * Text that comes from the ledger, the reviewers or commit messages is untrusted and is written for the
 * factory, not for the PR: mentions are escaped, and the job ID, `.vost` and local absolute paths are removed.
 */
export function scrub(project: Project, job: Job, text: string): string {
  const roots = [join(dirname(project.root), `.worktrees-${project.name}`), project.root, homedir()].filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
  let out = text;
  for (const r of roots) out = out.split(r).join("<local path>");
  out = out.split(job.id).join("(job)");
  out = out.replace(/\/(?:Users|home|private|tmp|var|root)\/[^\s`'")\]]+/g, "<local path>");
  out = out.replace(/\.vost\b/g, "(factory)");
  return escapeMentions(out);
}

type LedgerNotes = { rulings: string[]; deferred: string[] };

/**
 * Reads ledger.md. A `# Slice <n>: <title>` heading opens the part of slice n; any other heading closes it.
 * Inside it, lines with `Ruling:` are decisions and lines with `minor (deferred)` are deferred minors.
 * `- slice <n>, minor: ...` lines (final-review minors written by the CLI) belong to slice n wherever they stand.
 */
export function ledgerNotes(ledger: string, n: number): LedgerNotes {
  const notes: LedgerNotes = { rulings: [], deferred: [] };
  let current: number | null = null;
  const clean = (l: string) => l.replace(/^\s*(?:[-*]\s+)?/, "").trim();
  for (const line of ledger.split("\n")) {
    const heading = /^#{1,6}\s/.test(line);
    if (heading) {
      const m = /^#\s+Slice\s+(\d+)\s*:/.exec(line);
      current = m ? Number(m[1]) : null;
      continue;
    }
    const minor = /^\s*[-*]\s+slice\s+(\d+),\s+minor:\s*(.+)$/.exec(line);
    if (minor) {
      if (Number(minor[1]) === n) notes.deferred.push(minor[2]!.trim());
      continue;
    }
    if (current !== n) continue;
    if (/Ruling:/.test(line)) notes.rulings.push(clean(line));
    else if (/minor \(deferred\)/i.test(line)) notes.deferred.push(clean(line));
  }
  return notes;
}

const list = (items: string[], none: string) => (items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : none);

async function checkLines(project: Project, job: Job, slice: Slice): Promise<string[]> {
  if (!slice.gate || slice.gateLog === null) return [];
  try {
    const raw = JSON.parse(await readFile(join(jobDir(project, job.id), "slices", String(slice.n), `gate-${slice.gateLog}.json`), "utf8")) as { checks?: { name: string; outcome: string }[] };
    return (raw.checks ?? []).map((c) => `${c.name}: ${c.outcome === "pass" ? "passed" : c.outcome}`);
  } catch {
    return [];
  }
}

/** The PR body of one slice. Decisions and findings appear only in the PR of the slice they belong to. */
export async function prBody(project: Project, job: Job, slice: Slice): Promise<string> {
  const ledger = await readFile(join(jobDir(project, job.id), "ledger.md"), "utf8").catch(() => "");
  const notes = ledgerNotes(ledger, slice.n);
  const subjects =
    slice.parentCommit && slice.headCommit ? ((await gitOut(worktreePath(project, slice), ["log", "--reverse", "--format=%s", `${slice.parentCommit}..${slice.headCommit}`])) ?? "") : "";
  const commits = subjects.split("\n").filter(Boolean);
  const checks = await checkLines(project, job, slice);
  const total = job.slices.length;

  const sections = [
    `## What changed\n\n${slice.title}${total > 1 ? ` (slice ${slice.n} of ${total} of "${job.title}")` : ""}\n\n${list(commits, "")}`.trimEnd(),
    ...(job.source.type === "linear" && job.source.ref.startsWith("https://linear.app/") ? [`## Requirements\n\n[${job.source.ticket ?? "Linear issue"}](${job.source.ref})`] : []),
    `## Checks\n\n${list(checks, "No check results were recorded.")}`,
    `## Decisions made during implementation\n\n${list(notes.rulings, "None.")}`,
    `## Deferred minor findings\n\n${list(notes.deferred, "None.")}`,
  ];
  return `${scrub(project, job, sections.join("\n\n"))}\n`;
}
