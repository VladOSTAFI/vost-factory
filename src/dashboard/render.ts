import MarkdownIt from "markdown-it";
import { waitingFor } from "../commands/status.js";
import type { Job } from "../job/schema.js";

export const COLUMNS = ["Design", "Plan", "Queue", "Build", "Review", "PR", "Done"] as const;
export type Column = (typeof COLUMNS)[number];

const COLUMN_OF: Record<Job["state"], Column> = {
  design: "Design",
  design_review: "Design",
  plan: "Plan",
  plan_review: "Plan",
  queued: "Queue",
  building: "Build",
  reviewing: "Review",
  publishing: "PR",
  pr_review: "PR",
  done: "Done",
  cancelled: "Done",
  blocked: "Build",
};

/** The column of a job; a blocked job stays in the column of the state it will resume to. */
export function columnOf(job: Pick<Job, "state" | "resumeState">): Column {
  return COLUMN_OF[job.state === "blocked" && job.resumeState ? job.resumeState : job.state];
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Raw HTML in the source is escaped (`html: false`); links go through markdown-it's validateLink,
 * which refuses javascript:, vbscript:, file: and data: targets, so those stay as plain text.
 * Images are switched off: the page makes no external requests.
 */
const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
md.disable("image");
const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options));
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  const t = tokens[i]!;
  t.attrSet("rel", "noopener noreferrer nofollow");
  t.attrSet("target", "_blank");
  return defaultLinkOpen(tokens, i, options, env, self);
};

export const renderMarkdown = (text: string): string => md.render(text);

/** A log or any text file: escaped, never interpreted. */
export const renderLog = (text: string): string => `<pre class="log">${escapeHtml(text)}</pre>`;

export const formatCost = (usd: number | null | undefined): string => (usd === null || usd === undefined ? "n/a" : `$${usd.toFixed(2)}`);

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function elapsedOf(job: Pick<Job, "state" | "createdAt" | "updatedAt">, now: Date): string {
  const end = job.state === "done" || job.state === "cancelled" ? Date.parse(job.updatedAt) : now.getTime();
  const start = Date.parse(job.createdAt);
  return Number.isNaN(start) || Number.isNaN(end) ? "n/a" : formatElapsed(end - start);
}

export type Attention = "waiting" | "blocked" | null;
export const attentionOf = (job: Job): Attention => (job.state === "blocked" ? "blocked" : waitingFor(job) ? "waiting" : null);

const safeUrl = (u: string) => /^https?:\/\//i.test(u);

/** Plain-language names for job states, as the user reads them on a card. */
export const STATE_LABEL: Record<Job["state"], string> = {
  design: "Writing design",
  design_review: "Design ready",
  plan: "Writing plan",
  plan_review: "Plan ready",
  queued: "Queued",
  building: "Building",
  reviewing: "Final review",
  publishing: "Opening PRs",
  pr_review: "PRs open",
  done: "Done",
  blocked: "Blocked",
  cancelled: "Cancelled",
};

/** The label of a job: a job finished without GitHub says so instead of "Done". */
export const labelOf = (job: Pick<Job, "state" | "publishedLocally">): string => (job.state === "done" && job.publishedLocally ? "Finished locally" : STATE_LABEL[job.state]);

/** Badge tone of a job state, named after the design system's badge types. */
export type Tone = "default" | "brand" | "success" | "warning" | "error" | "info";
export function toneOf(job: Job): Tone {
  if (job.state === "blocked") return "error";
  if (waitingFor(job)) return "warning";
  if (job.state === "done") return "success";
  if (job.state === "cancelled") return "default";
  if (job.state === "pr_review") return "info";
  return "brand";
}

/** Progress of one slice, for the segmented bar: done, failed gate, in progress, stale, not started. */
export type SliceStep = "done" | "failed" | "active" | "stale" | "pending";
export function sliceStep(s: Job["slices"][number]): SliceStep {
  if (s.state === "merged" || s.state === "passed") return "done";
  if (s.state === "stale") return "stale";
  if (s.gate?.verdict === "fail") return "failed";
  if (s.state === "building" || s.state === "gating") return "active";
  return "pending";
}

const STEP_LABEL: Record<SliceStep, string> = { done: "passed", failed: "gate failed", active: "in progress", stale: "needs restack", pending: "not started" };

function sliceBar(slices: Job["slices"]): string {
  if (slices.length === 0) return "";
  const steps = [...slices].sort((a, b) => a.n - b.n).map(sliceStep);
  const done = steps.filter((x) => x === "done").length;
  const label = `${done} of ${slices.length} slice${slices.length === 1 ? "" : "s"} passed`;
  const segs = steps.map((x, i) => `<span class="seg seg-${x}" title="Slice ${i + 1}: ${STEP_LABEL[x]}"></span>`).join("");
  return `<div class="progress"><div class="bar" role="img" aria-label="${label}">${segs}</div><span class="progress-label">${label}</span></div>`;
}

/** What the user has to do, in a few words for a card. Empty when nothing waits for them. */
export function shortWait(job: Job): string {
  switch (job.state) {
    case "design_review":
      return "Approve or revise the design";
    case "plan_review":
      return "Approve or revise the plan";
    case "blocked":
      return job.approvalBlocked ? "Approve the changed document again" : "Answer the question";
    case "pr_review":
      return "Review the pull requests";
    default:
      return "";
  }
}

/** The commands that move a job on from where it waits, to copy into Claude Code. */
export function nextCommands(job: Job): { label: string; command: string }[] {
  const approve = { label: "Approve", command: `/vost:approve ${job.id}` };
  const revise = { label: "Send back", command: `/vost:revise ${job.id} <what to change>` };
  switch (job.state) {
    case "design_review":
    case "plan_review":
      return [approve, revise];
    case "blocked":
      return job.approvalBlocked ? [approve, revise] : [{ label: "Answer", command: `/vost:answer ${job.id} <your answer>` }];
    case "done":
      return job.publishedLocally ? [{ label: "Ask for changes", command: `/vost:feedback ${job.id} <what to change>` }] : [];
    case "pr_review":
      return [{ label: "Ask for changes", command: `/vost:feedback ${job.id} <what to change>` }];
    default:
      return [];
  }
}

export function renderCard(job: Job, now: Date): string {
  const attn = attentionOf(job);
  const prs = job.slices.filter((s) => s.pr && safeUrl(s.pr.url)).length;
  const flag = attn === "blocked"
    ? `<p class="flag"><span class="badge solid-error">Needs your answer</span></p>`
    : attn === "waiting"
      ? `<p class="flag"><span class="badge solid-warning">Needs you</span><span class="flag-text">${escapeHtml(shortWait(job))}</span></p>`
      : "";
  const state = `<span class="badge tone-${toneOf(job)}"><span class="dot"></span>${escapeHtml(labelOf(job))}</span>`;
  return [
    `<article class="card${attn ? ` attn-${attn}` : ""}${job.state === "cancelled" ? " cancelled" : ""}" data-id="${escapeHtml(job.id)}" tabindex="0" role="button" aria-label="${escapeHtml(job.title)}, ${escapeHtml(labelOf(job))}">`,
    `<div class="card-top">${state}<span class="id">${escapeHtml(job.id.replace(/-.*/, ""))}</span></div>`,
    `<h3>${escapeHtml(job.title)}</h3>`,
    flag,
    sliceBar(job.slices),
    `<dl class="facts"><div><dt>Time</dt><dd>${elapsedOf(job, now)}</dd></div><div><dt>Cost</dt><dd><span class="cost">${formatCost(job.costUsd)}</span></dd></div>`,
    job.round > 0 ? `<div><dt>Round</dt><dd>${job.round}</dd></div>` : "",
    prs ? `<div><dt>PRs</dt><dd>${prs}</dd></div>` : "",
    `</dl></article>`,
  ].join("");
}

export const sourceText = (job: Job): string => (job.source.ticket ? `${job.source.ticket} (${job.source.type})` : job.source.type === "text" ? "typed request" : `${job.source.type}: ${job.source.ref}`);
