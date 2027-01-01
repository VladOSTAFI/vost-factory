import type { StageRow } from "./cost.js";

/** Shown for the two stages that run in the user's own Claude Code session. */
export const SESSION_NOTE = "n/a: runs in your session";
export const OVERLAP_NOTE = "durations overlap; cost and tokens add up";
export const COST_NOTES = [SESSION_NOTE, OVERLAP_NOTE];

export const fmtDuration = (sec: number | null): string => {
  if (sec === null) return "n/a";
  if (sec < 60) return `${Math.round(sec * 10) / 10}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m}m ${Math.round(sec % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
export const fmtTokens = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
export const fmtUsd = (n: number | null): string => (n === null ? "n/a" : `$${n.toFixed(2)}`);

/** Cells of one row: stage, runs, models, duration, tokens (all kinds), cost. */
export function stageCells(r: StageRow): string[] {
  if (r.stage === "design" || r.stage === "plan") return [r.stage, "-", SESSION_NOTE, "n/a", "n/a", "n/a"];
  const t = r.tokens;
  const tokens = r.runs === 0 ? "n/a" : fmtTokens(t.input + t.output + t.cacheRead + t.cacheWrite);
  return [r.stage, String(r.runs), r.models.join(", ") || "n/a", fmtDuration(r.durationSec), tokens, r.runs === 0 ? "n/a" : fmtUsd(r.costUsd)];
}

/** An aligned text table of the stage rows, then the overlap note. */
export function stageTable(rows: StageRow[], indent = ""): string {
  const head = ["stage", "runs", "model(s)", "duration", "tokens", "cost"];
  const cells = [head, ...rows.map(stageCells)];
  const w = head.map((_, i) => Math.max(...cells.map((c) => c[i]!.length)));
  const line = (c: string[]) => `${indent}${c.map((x, i) => x.padEnd(w[i]!)).join("  ").trimEnd()}\n`;
  return `${cells.map(line).join("")}${indent}${OVERLAP_NOTE}\n`;
}
