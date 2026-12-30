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
const link = (url: string, text: string) => (safeUrl(url) ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>` : escapeHtml(text));

function sliceChip(s: Job["slices"][number]): string {
  const gate = s.gate ? `gate ${s.gate.verdict}` : "no gate yet";
  const pr = s.pr ? ` ${link(s.pr.url, `PR #${s.pr.number}`)}` : "";
  return `<li class="slice s-${escapeHtml(s.state)}"><span class="n">${s.n}</span> ${escapeHtml(s.title)} <span class="chip">${escapeHtml(s.state)}</span> <span class="chip g-${s.gate?.verdict ?? "none"}">${gate}</span>${pr}</li>`;
}

export function renderCard(job: Job, now: Date): string {
  const attn = attentionOf(job);
  const wait = waitingFor(job);
  const source = job.source.ticket ? `${job.source.ticket} (${job.source.type})` : `${job.source.type}: ${job.source.ref}`;
  return [
    `<article class="card${attn ? ` attn-${attn}` : ""}${job.state === "cancelled" ? " cancelled" : ""}" data-id="${escapeHtml(job.id)}" tabindex="0">`,
    `<h3>${escapeHtml(job.title)}</h3>`,
    `<p class="meta">${escapeHtml(job.id)} · ${escapeHtml(job.state)}${job.resumeState ? ` (was ${escapeHtml(job.resumeState)})` : ""}</p>`,
    `<p class="meta">source: ${escapeHtml(source)}</p>`,
    attn ? `<p class="flag">${attn === "blocked" ? "blocked: needs your answer" : `waiting for you: ${escapeHtml(wait)}`}</p>` : "",
    job.slices.length ? `<ul class="slices">${job.slices.map(sliceChip).join("")}</ul>` : "",
    `<p class="meta">round ${job.round} · elapsed ${elapsedOf(job, now)} · cost <span class="cost">${formatCost(job.costUsd)}</span></p>`,
    `</article>`,
  ].join("");
}
