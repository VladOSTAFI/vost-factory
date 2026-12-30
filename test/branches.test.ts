import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkBranches, suggestBranch } from "../src/branches.js";
import { JobSchema, type Job } from "../src/job/schema.js";
import { findProject } from "../src/paths.js";
import { git, makeRepo, tmpDir } from "./helpers.js";

const job = (over: Partial<Job["source"]> = {}, title = "Export CSV"): Job =>
  JobSchema.parse({
    schemaVersion: 1,
    id: "003-export-csv",
    title,
    source: { type: "text", ref: "inline", sha256: "a".repeat(64), ...over },
    base: "main",
    state: "plan",
    createdAt: "x",
    updatedAt: "x",
  });

async function withRemote() {
  const repo = makeRepo();
  const bare = tmpDir("vost-bare-");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "origin", "main");
  return { repo, bare, project: await findProject(repo) };
}

describe("suggestBranch", () => {
  it("suggests feature/ENG-123 for one slice and feature/ENG-123-serializer in a stack", () => {
    const j = job({ type: "linear", ticket: "ENG-123" });
    expect(suggestBranch(j, { title: "CSV serializer" }, 1)).toBe("feature/ENG-123");
    expect(suggestBranch(j, { title: "Serializer" }, 2)).toBe("feature/ENG-123-serializer");
  });

  it("uses the title slug without a ticket, and never the job ID", () => {
    expect(suggestBranch(job(), { title: "x" }, 1)).toBe("feature/export-csv");
    expect(suggestBranch(job(), { title: "Export button" }, 2)).toBe("feature/export-csv-export-button");
  });
});

describe("checkBranches", () => {
  it("accepts free names", async () => {
    const { project } = await withRemote();
    expect(await checkBranches(project, ["feature/a", "feature/b"], { jobId: "003-export-csv" })).toEqual([]);
  });

  it("refuses a branch that contains the job ID", async () => {
    const { project } = await withRemote();
    const p = await checkBranches(project, ["feature/003-export-csv"], { jobId: "003-export-csv" });
    expect(p.map((x) => x.kind)).toEqual(["job-id"]);
  });

  it("refuses a branch that exists locally", async () => {
    const { repo, project } = await withRemote();
    git(repo, "branch", "feature/local");
    expect((await checkBranches(project, ["feature/local"])).map((x) => x.kind)).toEqual(["exists-local"]);
  });

  it("refuses a branch that exists only on the remote", async () => {
    const { repo, project } = await withRemote();
    git(repo, "push", "-q", "origin", "main:refs/heads/feature/remote-only");
    const p = await checkBranches(project, ["feature/remote-only"]);
    expect(p.map((x) => x.kind)).toEqual(["exists-remote"]);
  });

  it("refuses feature/ENG-123/x when feature/ENG-123 exists, and the reverse", async () => {
    const { repo, project } = await withRemote();
    git(repo, "branch", "feature/ENG-123");
    expect((await checkBranches(project, ["feature/ENG-123/x"])).map((x) => x.kind)).toEqual(["conflict"]);
    git(repo, "branch", "feature/deep/er");
    expect((await checkBranches(project, ["feature/deep"])).map((x) => x.kind)).toEqual(["conflict"]);
  });

  it("refuses invalid and clashing names within the plan", async () => {
    const { project } = await withRemote();
    const p = await checkBranches(project, ["bad name", "feature/a", "feature/a/b"]);
    expect(p.map((x) => x.kind).sort()).toEqual(["duplicate", "invalid"]);
  });

  it("works with no remote configured", async () => {
    const project = await findProject(makeRepo());
    expect(await checkBranches(project, ["feature/x"])).toEqual([]);
  });

  it("exits 4 (blocked) when the remote is configured but unreachable", async () => {
    const { repo, project } = await withRemote();
    git(repo, "remote", "set-url", "origin", "/nonexistent/path/xyz.git");
    await expect(checkBranches(project, ["feature/x"])).rejects.toMatchObject({ exitCode: 4 });
  });
});
