import { main } from "../src/cli.js";
import { request } from "node:http";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDashboard, type Dashboard } from "../src/dashboard/server.js";
import { columnOf, nextCommands, renderCard, renderMarkdown, shortWait, sliceStep, toneOf } from "../src/dashboard/render.js";
import { jobDir, updateJob } from "../src/job/store.js";
import { cleanupAfterEach, makeProject } from "./factory.js";

cleanupAfterEach();
const open: Dashboard[] = [];
afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
});

async function serve(project: Parameters<typeof startDashboard>[0]) {
  const d = await startDashboard(project, { port: 0 });
  open.push(d);
  return d;
}

/** Raw request, so the Host header and an unnormalised path can be chosen. */
function raw(port: number, path: string, opts: { method?: string; host?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("dashboard server", () => {
  it("every method except GET returns 405", async () => {
    const { project } = await makeProject();
    const d = await serve(project);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      expect((await raw(d.port, "/api/jobs", { method })).status, method).toBe(405);
    }
    expect((await raw(d.port, "/api/jobs")).status).toBe(200);
  });

  it("binds only to 127.0.0.1 and rejects a foreign Host header", async () => {
    const { project } = await makeProject();
    const d = await serve(project);
    expect(d.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect((await raw(d.port, "/api/jobs", { host: "evil.example" })).status).toBe(403);
    expect((await raw(d.port, "/api/jobs", { host: `evil.example:${d.port}` })).status).toBe(403);
    expect((await raw(d.port, "/api/jobs", { host: "127.0.0.1:1" })).status).toBe(403);
    expect((await raw(d.port, "/api/jobs", { host: `localhost:${d.port}` })).status).toBe(200);
  });

  it("../ and encoded traversal in :name return 404", async () => {
    const { project, job } = await makeProject();
    writeFileSync(join(jobDir(project, job.id), "request.md"), "hello");
    const d = await serve(project);
    const base = `/api/jobs/${job.id}/files`;
    expect((await raw(d.port, `${base}/request.md`)).body).toBe("hello");
    for (const name of ["../job.json", "..%2fjob.json", "%2e%2e%2fjob.json", "%2e%2e/job.json", "..%5cjob.json", "job.json", "request.md%00", "%252e%252e%252fjob.json", "slice-1-gate-1.log/../../job.json"]) {
      expect((await raw(d.port, `${base}/${name}`)).status, name).toBe(404);
    }
    expect((await raw(d.port, `/api/jobs/..%2f..%2fconfig.json`)).status).toBe(404);
    expect((await raw(d.port, `/api/jobs/${job.id}/files/../../${job.id}`)).status).toBe(404);
  });

  it("two projects get different ports and return only their own jobs", async () => {
    const a = await makeProject();
    const b = await makeProject();
    await updateJob(b.project, b.job.id, (j) => ({ ...j, title: "Other project job" }));
    const da = await startDashboard(a.project);
    const db = await startDashboard(b.project);
    open.push(da, db);
    expect(da.port).not.toBe(db.port);
    const ja = JSON.parse((await raw(da.port, "/api/jobs")).body);
    const jb = JSON.parse((await raw(db.port, "/api/jobs")).body);
    expect(ja.project).toBe(a.project.name);
    expect(jb.project).toBe(b.project.name);
    expect(ja.jobs.map((j: { title: string }) => j.title)).toEqual(["Export CSV"]);
    expect(jb.jobs.map((j: { title: string }) => j.title)).toEqual(["Other project job"]);
  });

  it("serves the page with a nonce CSP, no inline content scripts and no external requests", async () => {
    const { project } = await makeProject();
    const d = await serve(project);
    const r = await raw(d.port, "/");
    expect(r.status).toBe(200);
    const csp = String(r.headers["content-security-policy"]);
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(r.body.match(/<script\b/g)).toHaveLength(1);
    expect(r.body).toContain(`<script nonce="${nonce}">`);
    expect(r.body).not.toMatch(/https?:\/\//);
    expect(r.body).toContain("/api/jobs");
    expect(r.body).toContain("3000");
    expect(r.body).toContain("<h3>Cost</h3>");
    expect(r.body).toContain('id="p-cost"');
    expect(r.body).not.toMatch(/\sstyle="/);
  });

  it("the job detail has the stage rows and the notes", async () => {
    const { project, job } = await makeProject();
    await updateJob(project, job.id, (j) => ({
      ...j,
      runs: [{ stage: "implementation", agent: null, model: "claude-opus-5-5", attempt: 1, startedAt: null, endedAt: null, tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5 }],
    }));
    const d = await serve(project);
    const detail = JSON.parse((await raw(d.port, `/api/jobs/${job.id}`)).body);
    expect(detail.stages.map((s: { stage: string }) => s.stage)).toEqual(["design", "plan", "implementation", "gate"]);
    expect(detail.stages[2]).toMatchObject({ runs: 1, costUsd: 0.5, durationSec: null });
    expect(detail.costNotes).toEqual(["n/a: runs in your session", "durations overlap; cost and tokens add up"]);
  });

  it("an empty project returns an empty board; details and files come from the job folder", async () => {
    const { project, job } = await makeProject();
    const dir = jobDir(project, job.id);
    mkdirSync(join(dir, "slices", "1"), { recursive: true });
    mkdirSync(join(dir, "reviews", "round-1"), { recursive: true });
    writeFileSync(join(dir, "slices", "1", "gate-1.log"), "FAIL <b>boom</b>\n");
    writeFileSync(join(dir, "reviews", "round-1", "reviewer-code.md"), "# Review\n");
    const d = await serve(project);
    const detail = JSON.parse((await raw(d.port, `/api/jobs/${job.id}`)).body);
    const titles = detail.sections.map((s: { title: string }) => s.title);
    expect(titles).toEqual(expect.arrayContaining(["Slice 1: gate log 1", "Review round 1: reviewer-code", "History"]));
    expect(detail.sections.find((s: { title: string }) => s.title.startsWith("Slice 1")).html).toContain("&lt;b&gt;boom");
    expect((await raw(d.port, `/api/jobs/${job.id}/files/slice-1-gate-1.log`)).body).toBe("FAIL <b>boom</b>\n");
    expect((await raw(d.port, `/api/jobs/${job.id}/files/review-1-reviewer-code.md`)).status).toBe(200);
    expect((await raw(d.port, "/api/jobs/999-nope")).status).toBe(404);
    expect((await raw(d.port, "/elsewhere")).status).toBe(404);
  });

  it("an empty jobs folder gives an empty list", async () => {
    const { project } = await makeProject();
    const empty = { ...project, jobsDir: join(project.vostDir, "no-jobs") };
    const d = await serve(empty);
    expect(JSON.parse((await raw(d.port, "/api/jobs")).body).jobs).toEqual([]);
  });
});

describe("render", () => {
  it("<script> in request.md appears as text", async () => {
    const html = renderMarkdown("hello <script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("a javascript: link is not rendered as a link", () => {
    for (const md of ["[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](vbscript:y)", "[x](data:text/html,hi)", "<javascript:alert(1)>"]) {
      expect(renderMarkdown(md), md).not.toContain("<a ");
    }
    expect(renderMarkdown("[ok](https://example.com)")).toContain('<a href="https://example.com"');
    expect(renderMarkdown("![x](https://evil.example/a.png)")).not.toContain("<img");
  });

  it("a missing cost is shown as n/a", async () => {
    const { job } = await makeProject();
    expect(renderCard(job, new Date())).toContain('<span class="cost">n/a</span>');
    expect(renderCard({ ...job, costUsd: 1.234 }, new Date())).toContain('<span class="cost">$1.23</span>');
  });

  it("escapes titles, highlights waiting and blocked cards, and maps blocked to its resume column", async () => {
    const { job } = await makeProject();
    const evil = { ...job, title: "<script>x</script>", state: "design_review" as const };
    const card = renderCard(evil, new Date());
    expect(card).not.toContain("<script>");
    expect(card).toContain("attn-waiting");
    const blocked = { ...job, state: "blocked" as const, resumeState: "reviewing" as const };
    expect(renderCard(blocked, new Date())).toContain("attn-blocked");
    expect(columnOf(blocked)).toBe("Review");
    expect(columnOf({ state: "cancelled", resumeState: null })).toBe("Done");
  });
});

describe("dashboard cards and details", () => {
  it("names the state in plain words, shows slice progress and what waits for the user", async () => {
    const { job } = await makeProject();
    const [a, b] = job.slices;
    const progressed = { ...job, slices: [{ ...a!, state: "passed" as const }, { ...b!, state: "building" as const, gate: { verdict: "fail" as const, commit: "c", parent: "p", configSha256: "x" } }] };
    const card = renderCard(progressed, new Date());
    expect(card).toContain("Building");
    expect(card).toContain('aria-label="1 of 2 slices passed"');
    expect(card).toContain("seg-done");
    expect(card).toContain("seg-failed");
    expect(sliceStep({ ...a!, state: "stale" })).toBe("stale");
    expect(sliceStep({ ...a!, state: "gating", gate: null })).toBe("active");
    const review = { ...job, state: "plan_review" as const };
    expect(renderCard(review, new Date())).toContain("Approve or revise the plan");
    expect(toneOf(review)).toBe("warning");
    expect(toneOf({ ...job, state: "blocked" })).toBe("error");
    expect(shortWait(job)).toBe("");
  });

  it("offers the commands that move a waiting job on", async () => {
    const { job } = await makeProject();
    expect(nextCommands({ ...job, state: "design_review" }).map((c) => c.command)).toEqual([`/vost:approve ${job.id}`, `/vost:revise ${job.id} <what to change>`]);
    expect(nextCommands({ ...job, state: "blocked" }).map((c) => c.label)).toEqual(["Answer"]);
    expect(nextCommands({ ...job, state: "blocked", approvalBlocked: true }).map((c) => c.label)).toEqual(["Approve", "Send back"]);
    expect(nextCommands({ ...job, state: "pr_review" })[0]!.command).toBe(`/vost:feedback ${job.id} <what to change>`);
    expect(nextCommands(job)).toEqual([]);
  });

  it("the detail payload carries labels, commands, slice steps and readable history states", async () => {
    const { project, job } = await makeProject();
    await updateJob(project, job.id, (j) => ({ ...j, state: "design_review" }));
    writeFileSync(join(jobDir(project, job.id), "events.jsonl"), `${JSON.stringify({ at: "t", from: "design", to: "design_review" })}\n${JSON.stringify({ at: "t", from: "toString", to: "x" })}\n`);
    const d = await serve(project);
    const detail = JSON.parse((await raw(d.port, `/api/jobs/${job.id}`)).body);
    expect(detail.stateLabel).toBe("Design ready");
    expect(detail.tone).toBe("warning");
    expect(detail.commands[0].command).toBe(`/vost:approve ${job.id}`);
    expect(detail.slices.map((s: { step: string }) => s.step)).toEqual(["pending", "pending"]);
    const history = detail.sections.find((s: { title: string }) => s.title === "History").html;
    expect(history).toContain("Writing design");
    expect(history).toContain("toString");
  });
});

describe("dashboard files", () => {
  it("a symlinked job file is not served, and a huge file is truncated", async () => {
    const { project, job } = await makeProject();
    const dir = jobDir(project, job.id);
    writeFileSync(join(project.root, "secret.txt"), "SECRET");
    symlinkSync(join(project.root, "secret.txt"), join(dir, "request.md"));
    writeFileSync(join(dir, "ledger.md"), "x".repeat(1_500_000));
    const d = await serve(project);
    expect((await raw(d.port, `/api/jobs/${job.id}/files/request.md`)).status).toBe(404);
    const detail = (await raw(d.port, `/api/jobs/${job.id}`)).body;
    expect(detail).not.toContain("SECRET");
    const big = await raw(d.port, `/api/jobs/${job.id}/files/ledger.md`);
    expect(big.body.length).toBeLessThan(1_000_100);
    expect(big.body).toContain("[truncated]");
  });
});

describe("dashboard and status for a job finished locally", () => {
  it("says Finished locally, lists the branches and offers feedback", async () => {
    const { project, job, repo } = await makeProject();
    const done = await updateJob(project, job.id, (j) => ({ ...j, state: "done", publishedLocally: true }));
    expect(renderCard(done, new Date())).toContain("Finished locally");
    expect(renderCard({ ...done, publishedLocally: false }, new Date())).not.toContain("Finished locally");
    expect(nextCommands(done)[0]!.command).toBe(`/vost:feedback ${job.id} <what to change>`);
    const d = await serve(project);
    const detail = JSON.parse((await raw(d.port, `/api/jobs/${job.id}`)).body);
    expect(detail.stateLabel).toBe("Finished locally");
    expect(detail.branches).toEqual(["feature/s1", "feature/s2"]);
    const out: string[] = [];
    await main(["status", job.id], { cwd: repo, out: (s) => out.push(s), err: () => {}, stdin: async () => "" });
    expect(out.join("")).toContain("Finished locally");
    expect(out.join("")).toContain("feature/s2");
    const page = (await raw(d.port, "/")).body;
    expect(page).not.toMatch(/https?:\/\//);
  });
});
