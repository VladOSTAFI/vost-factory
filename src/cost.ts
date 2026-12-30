import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import prices from "./prices.json" with { type: "json" };
import type { Job } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";

type Price = { input: number; output: number; cacheWrite: number; cacheWrite1h?: number; cacheRead: number };

export type CostOpts = {
  /** Folder that holds Claude Code's per-project transcript folders (default ~/.claude/projects). */
  transcriptRoot?: string;
};

export const defaultTranscriptRoot = () => process.env["VOST_TRANSCRIPT_ROOT"] ?? join(homedir(), ".claude", "projects");

/** How Claude Code names a project's transcript folder: every non-alphanumeric character becomes "-". */
export const encodeCwd = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** Price of a model id; a trailing date (-20250929) is ignored. Null when unknown. */
export function priceOf(model: string): Price | null {
  const id = model.replace(/-\d{8}$/, "").replace(/\[.*\]$/, "");
  const table = prices as unknown as Record<string, Price | string>;
  const p = Object.hasOwn(table, id) ? table[id] : undefined;
  return typeof p === "object" ? p : null;
}

type Usage = Record<string, unknown>;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** USD for one message, or null when the model has no price. */
export function messageCost(model: string, usage: Usage): number | null {
  const p = priceOf(model);
  if (!p) return null;
  const cc = typeof usage["cache_creation"] === "object" && usage["cache_creation"] !== null ? (usage["cache_creation"] as Usage) : null;
  const w1h = cc ? num(cc["ephemeral_1h_input_tokens"]) : 0;
  const w5m = cc ? num(cc["ephemeral_5m_input_tokens"]) : num(usage["cache_creation_input_tokens"]);
  const total =
    num(usage["input_tokens"]) * p.input +
    num(usage["output_tokens"]) * p.output +
    w5m * p.cacheWrite +
    w1h * (p.cacheWrite1h ?? p.cacheWrite) +
    num(usage["cache_read_input_tokens"]) * p.cacheRead;
  return total / 1e6;
}

type Row = { type?: unknown; message?: { id?: unknown; model?: unknown; usage?: unknown; content?: unknown } };

/** The text of the first user message of a transcript. */
function firstPrompt(rows: Row[]): string {
  const row = rows.find((r) => r.type === "user");
  const c = row?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n");
  return "";
}

type Msg = { model: string; usage: Usage };
type Parsed = { prompt: string; messages: Map<string, Msg>; bad: boolean };

function parseTranscript(text: string): Parsed {
  const rows: Row[] = [];
  let bad = false;
  const lines = text.split("\n");
  // a final line without a newline may be half written while an agent is running: ignore it if it does not parse
  const last = text.endsWith("\n") ? -1 : lines.length - 1;
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    try {
      const r: unknown = JSON.parse(line);
      if (r && typeof r === "object") rows.push(r as Row);
      else bad = true;
    } catch {
      if (i !== last) bad = true;
    }
  }
  const messages = new Map<string, Msg>();
  for (const r of rows) {
    const m = r.message;
    if (r.type !== "assistant" || !m || typeof m.id !== "string") continue;
    if (typeof m.model !== "string" || !m.usage || typeof m.usage !== "object") {
      bad = true;
      continue;
    }
    if (m.model === "<synthetic>") continue;
    // a streamed message is logged several times with growing usage; the last row is the final one
    messages.set(m.id, { model: m.model, usage: m.usage as Usage });
  }
  return { prompt: firstPrompt(rows), messages, bad };
}

async function transcriptFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await transcriptFiles(p)));
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

/** The transcript folders that can hold the project's agents: the project itself and its sibling worktree folder. */
async function projectFolders(project: Project, root: string): Promise<string[]> {
  const prefixes = [encodeCwd(project.root), encodeCwd(join(dirname(project.root), `.worktrees-${basename(project.root)}`))];
  const names = await readdir(root).catch(() => [] as string[]);
  return names.filter((n) => prefixes.some((p) => n === p || n.startsWith(`${p}-`))).map((n) => join(root, n));
}

const hasJobLine = (prompt: string, dir: string) => prompt.split(/\r?\n/).some((l) => l.trim() === `Job folder: ${dir}`);

/**
 * USD spent by the agents of each job, matched by the `Job folder:` line that starts every agent
 * prompt. A job maps to null when nothing matches, a line cannot be read or a model has no price:
 * the cost is unknown, never an exception. Each message ID is counted once.
 */
export async function jobCosts(project: Project, jobs: Job[], opts: CostOpts = {}): Promise<Map<string, number | null>> {
  const root = opts.transcriptRoot ?? defaultTranscriptRoot();
  const dirs = new Map(jobs.map((j) => [j.id, jobDir(project, j.id)]));
  const state = new Map(jobs.map((j) => [j.id, { seen: new Set<string>(), total: 0, found: false, unknown: false }]));
  const files = (await Promise.all((await projectFolders(project, root)).map(transcriptFiles))).flat().sort();
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("Job folder: ")) continue;
    const parsed = parseTranscript(text);
    for (const [id, dir] of dirs) {
      if (!hasJobLine(parsed.prompt, dir)) continue;
      const s = state.get(id)!;
      s.found = true;
      if (parsed.bad) s.unknown = true;
      for (const [mid, m] of parsed.messages) {
        if (s.seen.has(mid)) continue;
        s.seen.add(mid);
        const c = messageCost(m.model, m.usage);
        if (c === null) s.unknown = true;
        else s.total += c;
      }
    }
  }
  return new Map(jobs.map((j) => {
    const s = state.get(j.id)!;
    return [j.id, s.found && !s.unknown ? Math.round(s.total * 1e6) / 1e6 : null];
  }));
}

export async function jobCost(project: Project, job: Job, opts: CostOpts = {}): Promise<number | null> {
  return (await jobCosts(project, [job], opts)).get(job.id) ?? null;
}

/** The limit a job may reach before `next` blocks it; null when no limit is configured. */
export const costLimit = (maxCostUsdPerJob: number | null, job: Job): number | null => (maxCostUsdPerJob === null ? null : maxCostUsdPerJob + job.costExtraUsd);

export const overBudget = (maxCostUsdPerJob: number | null, job: Job, cost: number | null): boolean => {
  const limit = costLimit(maxCostUsdPerJob, job);
  return limit !== null && cost !== null && cost > limit;
};
