import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { approvalsValid, approveJob, documentFacts } from "../src/job/approvals.js";
import { resolveJob as resolveForApprove } from "../src/job/store.js";
import type { Project as ApproveProject } from "../src/paths.js";

/** The real entry point of `vost approve`, by reference. */
const approve = async (project: ApproveProject, ref: string) => (await approveJob(project, await resolveForApprove(project, ref))).job;
import { createJob, jobDir, resolveJob, updateJob } from "../src/job/store.js";
import { transition } from "../src/job/transitions.js";
import { findProject } from "../src/paths.js";
import { FAST_PLAN, STACK_PLAN, VALID_PLAN } from "./fixtures.js";
import { git, makeRepo } from "./helpers.js";

const source = { type: "text" as const, ref: "inline", sha256: "a".repeat(64) };

async function setup(state: "design" | "plan" = "design") {
  const repo = makeRepo();
  const project = await findProject(repo);
  const job = await createJob(project, { title: "Export CSV", source, base: "main" });
  const dir = jobDir(project, job.id);
  writeFileSync(join(dir, "design.md"), "# design\n");
  writeFileSync(join(dir, "plan.md"), VALID_PLAN);
  if (state === "plan") await updateJob(project, job.id, (j) => ({ ...j, state: "design_review" }));
  return { repo, project, id: job.id, dir };
}

/** design -> design_review -> plan -> plan_review, with both documents approved on the way. */
async function toPlanReview() {
  const s = await setup();
  await updateJob(s.project, s.id, (j) => ({ ...j, state: "design_review" }));
  await approve(s.project, s.id);
  await updateJob(s.project, s.id, (j) => ({ ...j, state: "plan_review" }));
  return s;
}

async function cli(cwd: string, args: string[], stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { cwd, out: (s) => out.push(s), err: (s) => err.push(s), stdin: async () => stdin });
  return { code, out: out.join(""), err: err.join("") };
}

describe("approvals", () => {
  it("approve in the design state is refused: nothing is waiting", async () => {
    const { project, id } = await setup();
    await expect(approve(project, id)).rejects.toThrow(/nothing is waiting/);
  });

  it("walks design -> queued with two approvals", async () => {
    const { project, id } = await toPlanReview();
    const queued = await approve(project, id);
    expect(queued.state).toBe("queued");
    expect(await approvalsValid(queued, project)).toEqual({ design: true, plan: true });
  });

  it("editing design.md after approval invalidates both approvals", async () => {
    const { project, id, dir } = await toPlanReview();
    const queued = await approve(project, id);
    writeFileSync(join(dir, "design.md"), "# design\nedited in an editor\n");
    expect(await approvalsValid(queued, project)).toEqual({ design: false, plan: false });
  });

  it("editing plan.md after approval invalidates only the plan", async () => {
    const { project, id, dir } = await toPlanReview();
    const queued = await approve(project, id);
    writeFileSync(join(dir, "plan.md"), "# plan\nedited\n");
    expect(await approvalsValid(queued, project)).toEqual({ design: true, plan: false });
  });

  it("editing plan.md while it waits for approval: approve records the new hash and prints it", async () => {
    const { repo, project, id, dir } = await toPlanReview();
    writeFileSync(join(dir, "plan.md"), "# plan\nchanged while waiting\n");
    const r = await cli(repo, ["approve", id]);
    expect(r.code).toBe(0);
    const job = await resolveJob(project, id);
    const sha = (await documentFacts(project, job)).planSha;
    expect(job.approvals.plan?.sha256).toBe(sha);
    expect(r.out).toContain(sha);
    expect(r.out).toContain("plan");
  });

  it("queued -> building is refused when an approval is no longer valid", async () => {
    const { project, id, dir } = await toPlanReview();
    const queued = await approve(project, id);
    writeFileSync(join(dir, "design.md"), "# design v2\n");
    const facts = { ...(await documentFacts(project, queued)), slotFree: true, baselineGreen: true };
    expect(() => transition(queued, "building", facts)).toThrow(/approval/);
  });

  it("approve with no reference picks the only job waiting, and lists several", async () => {
    const { repo, project, id } = await setup("plan");
    expect((await cli(repo, ["approve", ""])).out).toContain(id);
    const b = await createJob(project, { title: "Second", source, base: "main" });
    writeFileSync(join(jobDir(project, b.id), "design.md"), "x");
    await updateJob(project, b.id, (j) => ({ ...j, state: "design_review" }));
    await updateJob(project, id, (j) => ({ ...j, state: "design_review", approvals: { design: null, plan: null } }));
    const r = await cli(repo, ["approve", ""]);
    expect(r.code).toBe(3);
    expect(r.err).toContain(b.id);
  });

  it("rejects a reference that is not a plain id, ticket or branch", async () => {
    const { repo } = await setup();
    const r = await cli(repo, ["approve", "$(touch pwned)"]);
    expect(r.code).toBe(2);
  });
});

describe("submit, revise, answer, cancel, status", () => {
  it("submit moves design to design_review and plan to plan_review", async () => {
    const { repo, project, id } = await setup();
    expect((await cli(repo, ["submit", id])).code).toBe(0);
    expect((await resolveJob(project, id)).state).toBe("design_review");
    expect((await cli(repo, ["submit", id])).code).toBe(3);
    await cli(repo, ["approve", id]);
    expect((await cli(repo, ["submit", id])).code).toBe(0);
    expect((await resolveJob(project, id)).state).toBe("plan_review");
  });

  it("submit refuses when design.md is missing", async () => {
    const repo = makeRepo();
    const project = await findProject(repo);
    const job = await createJob(project, { title: "T", source, base: "main" });
    const r = await cli(repo, ["submit", job.id]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("design.md");
  });

  it("revise reads stdin verbatim, stores it, and sends the job back", async () => {
    const { repo, project, id, dir } = await toPlanReview();
    const text = "use `rm -rf` $(whoami) and \"quotes\"\n";
    expect((await cli(repo, ["revise", id], text)).code).toBe(0);
    let job = await resolveJob(project, id);
    expect(job.state).toBe("plan");
    expect(job.approvals.plan).toBeNull();
    expect(readFileSync(join(dir, "revisions.md"), "utf8")).toContain(text);
    await cli(repo, ["submit", id]);
    expect((await cli(repo, ["revise", id, "--to", "design"], "redo")).code).toBe(0);
    job = await resolveJob(project, id);
    expect(job.state).toBe("design");
    expect(job.approvals).toEqual({ design: null, plan: null });
  });

  it("revise refuses outside review states and empty text", async () => {
    const { repo, id } = await setup();
    expect((await cli(repo, ["revise", id], "x")).code).toBe(3);
    await cli(repo, ["submit", id]);
    expect((await cli(repo, ["revise", id], "  \n")).code).toBe(2);
    expect((await cli(repo, ["revise", id, "--to", "plan"], "x")).code).toBe(3);
  });

  it("answer appends to blocked.md and returns the job to resumeState", async () => {
    const { repo, project, id, dir } = await setup();
    await updateJob(project, id, (j) => ({ ...j, state: "building" }));
    expect((await cli(repo, ["answer", id], "x")).code).toBe(3);
    await updateJob(project, id, (j) => transition(j, "blocked", {}));
    writeFileSync(join(dir, "blocked.md"), "# Blocked\nWhich db?\n");
    expect((await cli(repo, ["answer", id], "use $(postgres)\n")).code).toBe(0);
    const job = await resolveJob(project, id);
    expect(job.state).toBe("building");
    expect(job.resumeState).toBeNull();
    const md = readFileSync(join(dir, "blocked.md"), "utf8");
    expect(md).toContain("Which db?");
    expect(md).toContain("use $(postgres)");
  });

  it("cancel works on unfinished jobs and never on finished ones", async () => {
    const { repo, project, id } = await setup();
    expect((await cli(repo, ["cancel", id])).code).toBe(0);
    expect((await resolveJob(project, id)).state).toBe("cancelled");
    expect((await cli(repo, ["cancel", id])).code).toBe(3);
  });

  it("status lists jobs and says what waits for you; --json is machine readable", async () => {
    const { repo, id } = await setup();
    await cli(repo, ["submit", id]);
    const r = await cli(repo, ["status"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(id);
    expect(r.out).toMatch(/approve/);
    const j = await cli(repo, ["status", id, "--json"]);
    const parsed = JSON.parse(j.out) as { id: string; state: string; approvalsValid: { design: boolean } };
    expect(parsed.id).toBe(id);
    expect(parsed.state).toBe("design_review");
    expect(parsed.approvalsValid.design).toBe(false);
    mkdirSync(join(repo, ".vost"), { recursive: true });
  });
});

describe("submit validates the plan", () => {
  it("stores each slice's surfaces from the plan", async () => {
    const { repo, project, id, dir } = await setup("plan");
    await updateJob(project, id, (j) => ({ ...j, state: "plan" }));
    writeFileSync(join(dir, "plan.md"), STACK_PLAN);
    expect((await cli(repo, ["submit", id])).code).toBe(0);
    const job = await resolveJob(project, id);
    expect(job.slices.map((s) => s.surfaces)).toEqual([[], ["ui"]]);
  });

  it("refuses an invalid plan.md with the reasons, and leaves the state alone", async () => {
    const { repo, project, id, dir } = await setup("plan");
    await updateJob(project, id, (j) => ({ ...j, state: "plan" }));
    writeFileSync(join(dir, "plan.md"), "# plan\n\n### Task 1: a\n");
    const r = await cli(repo, ["submit", id]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("vost-slices");
    expect((await resolveJob(project, id)).state).toBe("plan");
  });

  it("refuses a plan whose branch already exists, and records the slices when it passes", async () => {
    const { repo, project, id } = await setup("plan");
    await updateJob(project, id, (j) => ({ ...j, state: "plan" }));
    git(repo, "branch", "feature/do-it");
    const bad = await cli(repo, ["submit", id]);
    expect(bad.code).toBe(3);
    expect(bad.err).toContain("feature/do-it already exists locally");
    git(repo, "branch", "-q", "-D", "feature/do-it");
    expect((await cli(repo, ["submit", id])).code).toBe(0);
    const job = await resolveJob(project, id);
    expect(job.state).toBe("plan_review");
    expect(job.slices).toMatchObject([{ n: 1, branch: "feature/do-it", surfaces: [] }]);
    expect(job.slices[0]!.worktree).toMatch(/^\.\.\/\.worktrees-.+\/feature\/do-it$/);
  });
});

describe("a fast plan with fastPath off", () => {
  const config = (fastPath: boolean) => JSON.stringify({ schemaVersion: 1, setup: [], checks: [{ name: "ok", run: "true", timeoutSec: 30 }], fastPath });
  const refusal = /this plan uses the fast path, but fastPath is false in \.vost\/config\.json/;

  async function fastJob(fastPath: boolean, state: "plan" | "plan_review") {
    const s = await setup();
    mkdirSync(join(s.repo, ".vost"), { recursive: true });
    writeFileSync(join(s.repo, ".vost", "config.json"), config(fastPath));
    writeFileSync(join(s.dir, "plan.md"), FAST_PLAN);
    await updateJob(s.project, s.id, (j) => ({ ...j, state }));
    return s;
  }

  it("is refused at submit, and with fastPath on submit sets job.fast", async () => {
    const off = await fastJob(false, "plan");
    const r = await cli(off.repo, ["submit", off.id]);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(refusal);
    const on = await fastJob(true, "plan");
    expect((await cli(on.repo, ["submit", on.id])).code).toBe(0);
    expect((await resolveJob(on.project, on.id)).fast).toBe(true);
  });

  it("is refused at approve of the plan", async () => {
    const s = await fastJob(false, "plan_review");
    await expect(approve(s.project, s.id)).rejects.toThrow(refusal);
  });
});
