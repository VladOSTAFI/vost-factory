import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import prices from "./prices.json" with { type: "json" };
import type { Job, Run } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";
import type { Stage } from "./prompts/stage.js";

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

type Row = { type?: unknown; timestamp?: unknown; message?: { id?: unknown; model?: unknown; usage?: unknown; content?: unknown } };

/** The text of the first user message of a transcript. */
function firstPrompt(rows: Row[]): string {
  const row = rows.find((r) => r.type === "user");
  const c = row?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n");
  return "";
}

type Msg = { model: string; usage: Usage };
type Parsed = { rows: Row[]; prompt: string; messages: Map<string, Msg>; bad: boolean; first: string | null; last: string | null };

/** The ISO string of a row's timestamp, or null when it has none or it is not a date. */
const stamp = (r: Row | undefined): string | null => (r && typeof r.timestamp === "string" && !Number.isNaN(Date.parse(r.timestamp)) ? r.timestamp : null);

function readRows(text: string): { rows: Row[]; bad: boolean } {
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
  return { rows, bad };
}

/** The messages of some rows by ID; a streamed message is logged several times, the last row is the final one. */
function collect(rows: Row[]): { messages: Map<string, Msg>; bad: boolean } {
  const messages = new Map<string, Msg>();
  let bad = false;
  for (const r of rows) {
    const m = r.message;
    if (r.type !== "assistant" || !m || typeof m.id !== "string") continue;
    if (typeof m.model !== "string" || !m.usage || typeof m.usage !== "object") {
      bad = true;
      continue;
    }
    if (m.model === "<synthetic>") continue;
    messages.set(m.id, { model: m.model, usage: m.usage as Usage });
  }
  return { messages, bad };
}

function parseTranscript(text: string): Parsed {
  const r = readRows(text);
  const c = collect(r.rows);
  const turns = r.rows.filter((x) => x.type === "user" || x.type === "assistant");
  return { rows: r.rows, prompt: firstPrompt(r.rows), messages: c.messages, bad: r.bad || c.bad, first: stamp(turns[0]), last: stamp(turns[turns.length - 1]) };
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

export type { Run };
export type Tokens = Run["tokens"];
export type StageRow = { stage: Stage; runs: number; models: string[]; durationSec: number | null; tokens: Tokens; costUsd: number | null };
export type JobCost = { total: number | null; runs: Run[]; stages: StageRow[] };

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const addTokens = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
const usageTokens = (u: Usage): Tokens => ({
  input: num(u["input_tokens"]),
  output: num(u["output_tokens"]),
  cacheRead: num(u["cache_read_input_tokens"]),
  cacheWrite: num(u["cache_creation_input_tokens"]),
});
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

const STAGES: Stage[] = ["slice-lead", "implementation", "task-review", "final-review", "fixes", "feedback", "orchestration", "unknown"];
const BY_AGENT: Record<string, Stage> = { "vost:implementer": "implementation", "vost:task-reviewer": "task-review", "vost:slice-lead": "slice-lead" };
/** Stage order of the rows: the two stages that run in the user's session first, the gate after the implementation work. */
const ROW_ORDER: Stage[] = ["design", "plan", "slice-lead", "implementation", "task-review", "gate", "final-review", "fixes", "feedback", "orchestration", "unknown"];

/** The `agentType` of the `agent-<id>.meta.json` next to a subagent transcript, or null. */
async function agentType(file: string): Promise<string | null> {
  try {
    const meta: unknown = JSON.parse(await readFile(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
    const t = meta && typeof meta === "object" ? (meta as { agentType?: unknown }).agentType : undefined;
    return typeof t === "string" ? t : null;
  } catch {
    return null;
  }
}

const promptField = (prompt: string, name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(prompt.replace(/\r/g, ""))?.[1]?.trim() ?? null;

function stageOf(prompt: string, agent: string | null): Stage {
  const s = promptField(prompt, "Stage");
  if (s && (STAGES as string[]).includes(s)) return s as Stage;
  return (agent !== null ? BY_AGENT[agent] : undefined) ?? "unknown";
}

/** Seconds the gate checks of the job took, from slices/<n>/gate-<k>.json. */
export async function gateSeconds(project: Project, job: Job): Promise<number> {
  let total = 0;
  const base = join(jobDir(project, job.id), "slices");
  for (const n of await readdir(base).catch(() => [] as string[])) {
    for (const f of await readdir(join(base, n)).catch(() => [] as string[])) {
      if (!/^gate-\d+\.json$/.test(f)) continue;
      try {
        const r = JSON.parse(await readFile(join(base, n, f), "utf8")) as { checks?: { seconds?: unknown }[] };
        for (const c of r.checks ?? []) total += num(c?.seconds);
      } catch {
        // an unreadable gate file adds no time
      }
    }
  }
  return Math.round(total * 10) / 10;
}

type RunAcc = { run: Run; raw: number | null };

function buildRows(accs: RunAcc[], gateSec: number): { stages: StageRow[]; total: number | null } {
  const rows: StageRow[] = [];
  let total = 0;
  let unknown = accs.length === 0;
  for (const stage of ROW_ORDER) {
    if (stage === "design" || stage === "plan") {
      rows.push({ stage, runs: 0, models: [], durationSec: null, tokens: zeroTokens(), costUsd: null });
      continue;
    }
    if (stage === "gate") {
      rows.push({ stage, runs: 0, models: [], durationSec: gateSec, tokens: zeroTokens(), costUsd: null });
      continue;
    }
    const mine = accs.filter((a) => a.run.stage === stage);
    if (mine.length === 0) continue;
    const durations = mine.map((a) => duration(a.run));
    const costs = mine.map((a) => a.raw);
    const known = costs.every((c) => c !== null);
    if (known) total += costs.reduce<number>((s, c) => s + c!, 0);
    else unknown = true;
    rows.push({
      stage,
      runs: mine.length,
      models: [...new Set(mine.flatMap((a) => (a.run.model ? a.run.model.split(", ") : [])))],
      durationSec: durations.every((d) => d !== null) ? Math.round(durations.reduce<number>((s, d) => s + d!, 0) * 10) / 10 : null,
      tokens: mine.reduce((t, a) => addTokens(t, a.run.tokens), zeroTokens()),
      costUsd: known ? costs.reduce<number>((s, c) => s + c!, 0) : null,
    });
  }
  return { stages: rows, total: unknown ? null : round6(total) };
}

/** The stage rows of a job from its saved runs (no transcripts read); the gate row shows `gateSec`. */
export const stageRows = (job: Job, gateSec = 0): StageRow[] => buildRows(job.runs.map((run) => ({ run, raw: run.costUsd })), gateSec).stages;

const duration = (r: Run): number | null => {
  if (r.startedAt === null || r.endedAt === null) return null;
  const d = (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000;
  return d >= 0 ? d : null;
};

/**
 * One run per agent transcript of each job, matched by the `Job folder:` line that starts every
 * agent prompt: stage, attempt, models, tokens, cost and the time between the first and last row.
 * A cost is null when a line cannot be read or a model has no price; a duration is null when the
 * first or last row has no timestamp. Each message ID is counted once per job.
 */
export async function jobRuns(project: Project, jobs: Job[], opts: CostOpts = {}): Promise<Map<string, JobCost>> {
  const root = opts.transcriptRoot ?? defaultTranscriptRoot();
  const dirs = new Map(jobs.map((j) => [j.id, jobDir(project, j.id)]));
  const state = new Map(jobs.map((j) => [j.id, { seen: new Set<string>(), accs: [] as RunAcc[] }]));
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
    let agent: string | null | undefined;
    for (const [id, dir] of dirs) {
      if (!hasJobLine(parsed.prompt, dir)) continue;
      const s = state.get(id)!;
      agent ??= await agentType(file);
      let tokens = zeroTokens();
      let raw: number | null = parsed.bad ? null : 0;
      const models = new Set<string>();
      for (const [mid, m] of parsed.messages) {
        if (s.seen.has(mid)) continue;
        s.seen.add(mid);
        models.add(m.model);
        tokens = addTokens(tokens, usageTokens(m.usage));
        const c = messageCost(m.model, m.usage);
        raw = raw === null || c === null ? null : raw + c;
      }
      const attempt = Number(promptField(parsed.prompt, "Attempt"));
      s.accs.push({
        raw,
        run: {
          stage: stageOf(parsed.prompt, agent),
          agent,
          model: models.size > 0 ? [...models].join(", ") : null,
          attempt: Number.isInteger(attempt) && attempt >= 1 ? attempt : 1,
          startedAt: parsed.first,
          endedAt: parsed.last,
          tokens,
          costUsd: raw === null ? null : round6(raw),
        },
      });
    }
  }
  const out = new Map<string, JobCost>();
  for (const j of jobs) {
    const { accs } = state.get(j.id)!;
    const { stages, total } = buildRows(accs, await gateSeconds(project, j));
    out.set(j.id, { total, runs: accs.map((a) => a.run), stages });
  }
  return out;
}

/** USD spent by the agents of each job; null when nothing matches or a cost is unknown. See `jobRuns`. */
export async function jobCosts(project: Project, jobs: Job[], opts: CostOpts = {}): Promise<Map<string, number | null>> {
  const runs = await jobRuns(project, jobs, opts);
  return new Map([...runs].map(([id, c]) => [id, c.total]));
}

/** The binary and the verb, with the closing quote of `"${CLAUDE_PLUGIN_ROOT}/bin/vost" runner-start` allowed between. */
const RUNNER_START = /\bvost(?:\.mjs)?["']?\s+runner-start\b/;

const isRunnerStart = (r: Row): boolean =>
  r.type === "assistant" &&
  Array.isArray(r.message?.content) &&
  (r.message.content as unknown[]).some((b) => {
    if (!b || typeof b !== "object") return false;
    const t = b as { type?: unknown; name?: unknown; input?: { command?: unknown } };
    return t.type === "tool_use" && t.name === "Bash" && typeof t.input?.command === "string" && RUNNER_START.test(t.input.command);
  });

/**
 * What the orchestrating session cost: the messages of the project's main-session transcripts from
 * the Bash call of `vost runner-start` on (what came before is design and plan). Null cost when
 * no session started a runner or a price is missing.
 */
export async function orchestrationCost(project: Project, opts: CostOpts = {}): Promise<{ costUsd: number | null; runs: number; tokens: Tokens }> {
  const root = opts.transcriptRoot ?? defaultTranscriptRoot();
  const files = (await Promise.all((await projectFolders(project, root)).map(transcriptFiles))).flat().filter((f) => !f.split(sep).includes("subagents")).sort();
  const seen = new Set<string>();
  let tokens = zeroTokens();
  let total = 0;
  let unknown = false;
  let runs = 0;
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("runner-start")) continue;
    const r = readRows(text);
    const at = r.rows.findIndex(isRunnerStart);
    if (at < 0) continue;
    const c = collect(r.rows.slice(at));
    runs++;
    if (r.bad || c.bad) unknown = true;
    for (const [mid, m] of c.messages) {
      if (seen.has(mid)) continue;
      seen.add(mid);
      tokens = addTokens(tokens, usageTokens(m.usage));
      const cost = messageCost(m.model, m.usage);
      if (cost === null) unknown = true;
      else total += cost;
    }
  }
  return { costUsd: runs > 0 && !unknown ? round6(total) : null, runs, tokens };
}

/** The limit a job may reach before `next` blocks it; null when no limit is configured. */
export const costLimit = (maxCostUsdPerJob: number | null, job: Job): number | null => (maxCostUsdPerJob === null ? null : maxCostUsdPerJob + job.costExtraUsd);

export const overBudget = (maxCostUsdPerJob: number | null, job: Job, cost: number | null): boolean => {
  const limit = costLimit(maxCostUsdPerJob, job);
  return limit !== null && cost !== null && cost > limit;
};
