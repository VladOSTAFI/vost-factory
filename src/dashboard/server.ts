import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gateSeconds, stageRows } from "../cost.js";
import { COST_NOTES } from "../costText.js";
import { localBranches, waitingFor } from "../commands/status.js";
import { JOB_ID, type Job } from "../job/schema.js";
import { jobDir, readJob } from "../job/store.js";
import type { Project } from "../paths.js";
import indexHtml from "./index.html";
import { attentionOf, COLUMNS, columnOf, elapsedOf, escapeHtml, formatCost, labelOf, renderCard, renderLog, renderMarkdown, nextCommands, shortWait, sliceStep, sourceText, STATE_LABEL, toneOf } from "./render.js";

export type DashboardOpts = {
  /** 0 picks any free port; by default a port derived from the project path, or the next free one. */
  port?: number;
  now?: () => Date;
};

export type Dashboard = { url: string; port: number; close(): Promise<void> };

const MAX_FILE = 1_000_000;
const FLAT_FILES = new Set(["request.md", "design.md", "plan.md", "ledger.md", "blocked.md", "events.jsonl"]);

/**
 * Maps the flat name of a known job file to its place inside the job folder. Nothing else can be
 * named: a name that matches no pattern (including ones with separators or dots) is unknown.
 */
export function knownFile(name: string): string | null {
  if (FLAT_FILES.has(name)) return name;
  let m = /^feedback-(\d{1,4})\.md$/.exec(name);
  if (m) return `feedback-${m[1]}.md`;
  m = /^slice-(\d{1,3})-gate-(\d{1,4})\.log$/.exec(name);
  if (m) return join("slices", m[1]!, `gate-${m[2]}.log`);
  m = /^review-(\d{1,3})-(reviewer-code|reviewer-security|reviewer-ui)\.md$/.exec(name);
  if (m) return join("reviews", `round-${m[1]}`, `${m[2]}.md`);
  return null;
}

async function readText(file: string): Promise<string | null> {
  let fh;
  try {
    const l = await lstat(file);
    if (!l.isFile()) return null; // symlinks and directories are not served
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buf = Buffer.alloc(MAX_FILE + 1);
    const { bytesRead } = await fh.read(buf, 0, MAX_FILE + 1, 0);
    const text = buf.subarray(0, Math.min(bytesRead, MAX_FILE)).toString("utf8");
    return bytesRead > MAX_FILE ? `${text}\n[truncated]\n` : text;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

async function loadJobs(project: Project): Promise<Job[]> {
  const names = await readdir(project.jobsDir).catch(() => [] as string[]);
  const jobs = await Promise.all(names.filter((n) => JOB_ID.test(n)).sort().map((id) => readJob(project, id).catch(() => null)));
  return jobs.filter((j): j is Job => j !== null);
}

const numbered = (names: string[], re: RegExp) =>
  names.flatMap((n) => {
    const m = re.exec(n);
    return m ? [{ name: n, k: Number(m[1]) }] : [];
  }).sort((a, b) => a.k - b.k);

type Section = { title: string; html: string };

async function details(project: Project, job: Job, now: Date) {
  const dir = jobDir(project, job.id);
  const sections: Section[] = [];
  const md = async (title: string, name: string) => {
    const text = await readText(join(dir, name));
    if (text !== null) sections.push({ title, html: renderMarkdown(text) });
  };
  await md("Blocked", "blocked.md");
  await md("Request", "request.md");
  await md("Design", "design.md");
  await md("Plan", "plan.md");
  await md("Ledger", "ledger.md");
  for (const s of [...job.slices].sort((a, b) => a.n - b.n)) {
    const logs = numbered(await readdir(join(dir, "slices", String(s.n))).catch(() => [] as string[]), /^gate-(\d+)\.log$/);
    for (const l of logs) {
      const text = await readText(join(dir, "slices", String(s.n), l.name));
      if (text !== null) sections.push({ title: `Slice ${s.n}: gate log ${l.k}`, html: renderLog(text) });
    }
  }
  const rounds = numbered(await readdir(join(dir, "reviews")).catch(() => [] as string[]), /^round-(\d+)$/);
  for (const r of rounds) {
    for (const f of (await readdir(join(dir, "reviews", r.name)).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort()) {
      const text = await readText(join(dir, "reviews", r.name, f));
      if (text !== null) sections.push({ title: `Review round ${r.k}: ${f.replace(/\.md$/, "")}`, html: renderMarkdown(text) });
    }
  }
  const events = await readText(join(dir, "events.jsonl"));
  if (events !== null) {
    const rows = events.split("\n").flatMap((l) => {
      try {
        const e = JSON.parse(l) as { at?: unknown; from?: unknown; to?: unknown };
        const label = (v: unknown) => escapeHtml(typeof v === "string" && Object.hasOwn(STATE_LABEL, v) ? STATE_LABEL[v as Job["state"]] : String(v ?? "-"));
        return [`<tr><td class="when">${escapeHtml(String(e.at))}</td><td>${label(e.from)}</td><td>${label(e.to)}</td></tr>`];
      } catch {
        return [];
      }
    });
    sections.push({ title: "History", html: `<table class="history"><thead><tr><th>When</th><th>From</th><th>To</th></tr></thead><tbody>${rows.join("")}</tbody></table>` });
  }
  return {
    ...summary(job, now),
    stateLabel: labelOf(job),
    branches: localBranches(job),
    shortWait: shortWait(job) || null,
    commands: nextCommands(job),
    resumeLabel: job.resumeState ? STATE_LABEL[job.resumeState] : null,
    tone: toneOf(job),
    source: sourceText(job),
    base: job.base,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    slices: [...job.slices].sort((a, b) => a.n - b.n).map((s) => ({
      n: s.n,
      title: s.title,
      state: s.state,
      step: sliceStep(s),
      branch: s.branch,
      attempt: s.attempt,
      gate: s.gate?.verdict ?? null,
      pr: s.pr && /^https?:\/\//i.test(s.pr.url) ? s.pr.url : null,
      prNumber: s.pr?.number ?? null,
    })),
    stages: stageRows(job, await gateSeconds(project, job)),
    costNotes: COST_NOTES,
    sections,
  };
}

function summary(job: Job, now: Date) {
  return {
    id: job.id,
    title: job.title,
    state: job.state,
    column: columnOf(job),
    attention: attentionOf(job),
    waitingFor: waitingFor(job) || null,
    round: job.round,
    elapsed: elapsedOf(job, now),
    costUsd: job.costUsd,
    costText: formatCost(job.costUsd),
    html: renderCard(job, now),
  };
}

/** The decoded path segments of the raw request path, or null when any of them could escape. */
function segments(rawPath: string): string[] | null {
  const out: string[] = [];
  for (const raw of rawPath.split("/").slice(1)) {
    let s: string;
    try {
      s = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (s === "." || s === ".." || /[/\\\0]/.test(s)) return null;
    out.push(s);
  }
  return out;
}

function startPort(project: Project): number {
  return 47000 + (createHash("sha256").update(project.root).digest().readUInt16BE(0) % 2000);
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/** A read-only HTTP server on 127.0.0.1 for one project. */
export async function startDashboard(project: Project, opts: DashboardOpts = {}): Promise<Dashboard> {
  const now = opts.now ?? (() => new Date());
  let port = 0;

  const send = (res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...headers,
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
  const notFound = (res: ServerResponse) => json(res, 404, { error: "not found" });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") return send(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "read-only" }), { allow: "GET" });
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(res, 403, { error: "bad host" });
    const rawPath = (req.url ?? "/").split(/[?#]/)[0]!;
    if (!rawPath.startsWith("/")) return notFound(res);

    if (rawPath === "/") {
      const nonce = randomBytes(16).toString("base64");
      const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      return send(res, 200, "text/html; charset=utf-8", indexHtml.replaceAll("{{NONCE}}", nonce), { "content-security-policy": csp });
    }
    const seg = segments(rawPath);
    if (!seg || seg[0] !== "api" || seg[1] !== "jobs") return notFound(res);
    const at = now();
    if (seg.length === 2) {
      const jobs = await loadJobs(project);
      return json(res, 200, { project: project.name, generatedAt: at.toISOString(), columns: COLUMNS, jobs: jobs.map((j) => summary(j, at)) });
    }
    const id = seg[2]!;
    if (!JOB_ID.test(id)) return notFound(res);
    const job = await readJob(project, id).catch(() => null);
    if (!job) return notFound(res);
    if (seg.length === 3) return json(res, 200, await details(project, job, at));
    if (seg.length === 5 && seg[3] === "files") {
      const rel = knownFile(seg[4]!);
      const text = rel === null ? null : await readText(join(jobDir(project, id), rel));
      if (text === null) return notFound(res);
      return send(res, 200, "text/plain; charset=utf-8", text);
    }
    return notFound(res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    });
  });

  if (opts.port !== undefined) await listen(server, opts.port);
  else {
    const start = startPort(project);
    for (let i = 0; ; i++) {
      try {
        await listen(server, i < 50 ? start + i : 0);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || i >= 50) throw e;
      }
    }
  }
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
