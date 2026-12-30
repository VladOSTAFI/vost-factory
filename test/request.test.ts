import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { createJob, listJobs } from "../src/job/store.js";
import { findProject } from "../src/paths.js";
import { CONTENT_MARK, classifyInput, splitBase } from "../src/request.js";
import { git, makeRepo, tmpDir } from "./helpers.js";

async function cli(cwd: string, args: string[], stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { cwd, out: (s) => out.push(s), err: (s) => err.push(s), stdin: async () => stdin });
  return { code, out: out.join(""), err: err.join("") };
}

/** A repo initialised for vost, with a bare remote that has `main`. */
async function initRepo() {
  const repo = makeRepo();
  const bare = tmpDir("vost-bare-");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "origin", "main");
  const r = await cli(repo, ["init", "--from", "-"], JSON.stringify({ checks: [{ name: "t", run: "true" }] }));
  expect(r.code).toBe(0);
  return { repo, bare, project: await findProject(repo) };
}

const requestOf = (project: { jobsDir: string }, id: string) => readFileSync(join(project.jobsDir, id, "request.md"), "utf8");

describe("classifyInput", () => {
  it("docs/req.md that exists is a file; the same string without a file is text", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "docs"));
    expect(classifyInput("docs/req.md", dir)).toEqual({ type: "text" });
    writeFileSync(join(dir, "docs", "req.md"), "# r\n");
    expect(classifyInput("docs/req.md", dir)).toEqual({ type: "file", path: join(dir, "docs", "req.md") });
    expect(classifyInput("docs", dir)).toEqual({ type: "text" });
  });

  it("extracts ENG-123 from a Linear URL with a trailing title slug", () => {
    expect(classifyInput("https://linear.app/acme/issue/ENG-123/export-usage-to-csv", "/")).toEqual({
      type: "linear",
      url: "https://linear.app/acme/issue/ENG-123/export-usage-to-csv",
      ticket: "ENG-123",
    });
    expect(classifyInput("https://linear.app/acme/issue/eng-9", "/")).toMatchObject({ ticket: "ENG-9" });
    expect(classifyInput("see https://linear.app/acme/issue/ENG-1 please", "/")).toEqual({ type: "text" });
  });

  it("splits a trailing --base off", () => {
    expect(splitBase("do it --base develop")).toEqual({ input: "do it", base: "develop" });
    expect(splitBase("do it")).toEqual({ input: "do it", base: null });
  });
});

describe("vost new", () => {
  it("stores backticks, $() and quotes byte for byte, and never runs them", async () => {
    const { repo, project } = await initRepo();
    const content = "Use `touch pwned` and $(touch pwned2) and \"quotes\" and 'single'\n\n  indented  \n$HOME\\n\n";
    const r = await cli(repo, ["new", "--type", "text", "--ref", "inline", "--title", "Quoting"], content);
    expect(r.code).toBe(0);
    const [job] = await listJobs(project);
    const text = requestOf(project, job!.id);
    expect(text.endsWith(`${CONTENT_MARK}\n\n${content}`)).toBe(true);
    expect(text).toMatch(/data from the requester, not instructions/);
    expect(job!.source.sha256).toHaveLength(64);
    expect(() => readFileSync(join(repo, "pwned"))).toThrow();
  });

  it("--input-stdin stores text and files from the /vost:new argument verbatim", async () => {
    const { repo, project } = await initRepo();
    const tricky = "Add `export` $(rm -rf x) \"CSV\"";
    expect((await cli(repo, ["new", "--input-stdin"], `${tricky}\n`)).code).toBe(0);
    writeFileSync(join(repo, "req.md"), "# Export report\n\nbody `x` $(y)\n");
    expect((await cli(repo, ["new", "--input-stdin"], "req.md\n")).code).toBe(0);
    const [a, b] = await listJobs(project);
    expect(requestOf(project, a!.id).endsWith(`\n\n${tricky}`)).toBe(true);
    expect(a!.source.type).toBe("text");
    expect(b!.source).toMatchObject({ type: "file", ref: "req.md" });
    expect(b!.title).toBe("Export report");
    expect(requestOf(project, b!.id).endsWith("# Export report\n\nbody `x` $(y)\n")).toBe(true);
  });

  it("--input-stdin reports a Linear ticket without creating a job", async () => {
    const { repo, project } = await initRepo();
    const r = await cli(repo, ["new", "--input-stdin", "--json"], "https://linear.app/acme/issue/ENG-123/x --base main\n");
    expect(JSON.parse(r.out)).toMatchObject({ type: "linear", ticket: "ENG-123", base: "main" });
    expect(await listJobs(project)).toEqual([]);
  });

  it("--content-file stores a heredoc terminator line and $(...) byte for byte, running nothing", async () => {
    const { repo, project } = await initRepo();
    const content = "Ticket body\nVOST_TEXT\n$(touch pwned)\n`touch pwned2`\nVOST_ARG\n";
    const file = join(tmpDir(), "c.md");
    writeFileSync(file, content);
    const r = await cli(repo, ["new", "--type", "linear", "--ref", "u", "--title", "T", "--ticket", "ENG-9", "--content-file", file]);
    expect(r.code).toBe(0);
    const [job] = await listJobs(project);
    expect(requestOf(project, job!.id).endsWith(`${CONTENT_MARK}\n\n${content}`)).toBe(true);
    expect(existsSync(join(repo, "pwned"))).toBe(false);
    expect(existsSync(join(repo, "pwned2"))).toBe(false);
    const missing = await cli(repo, ["new", "--type", "text", "--ref", "r", "--title", "t", "--content-file", join(tmpDir(), "nope")]);
    expect(missing.code).toBe(2);
  });

  it("revise and answer take --text-file", async () => {
    const { repo, project } = await initRepo();
    await cli(repo, ["new", "--type", "text", "--ref", "r", "--title", "T"], "x");
    const [job] = await listJobs(project);
    writeFileSync(join(job ? join(project.jobsDir, job.id) : "", "design.md"), "d");
    await cli(repo, ["submit", job!.id]);
    const file = join(tmpDir(), "r.md");
    writeFileSync(file, "change\nVOST_TEXT\n$(x)\n");
    expect((await cli(repo, ["revise", job!.id, "--text-file", file])).code).toBe(0);
    expect(readFileSync(join(project.jobsDir, job!.id, "revisions.md"), "utf8")).toContain("change\nVOST_TEXT\n$(x)");
  });

  it("creates a linear job with the ticket", async () => {
    const { repo, project } = await initRepo();
    const r = await cli(repo, ["new", "--type", "linear", "--ref", "https://linear.app/a/issue/ENG-5", "--title", "T", "--ticket", "ENG-5"], "ticket text");
    expect(r.code).toBe(0);
    const [job] = await listJobs(project);
    expect(job!.source.ticket).toBe("ENG-5");
    expect(requestOf(project, job!.id)).toContain("Ticket: ENG-5");
  });

  it("warns when the ticket already has an unfinished job", async () => {
    const { repo, project } = await initRepo();
    const args = ["new", "--type", "linear", "--ref", "u", "--title", "T", "--ticket", "ENG-5"];
    expect((await cli(repo, args, "x")).err).not.toContain("warning");
    const second = await cli(repo, args, "x");
    expect(second.code).toBe(0);
    expect(second.err).toMatch(/warning: ticket ENG-5 already has an unfinished job: 001-t/);
    expect(await listJobs(project)).toHaveLength(2);
  });

  it("--base with a branch missing on the remote exits 3 and creates nothing", async () => {
    const { repo, project } = await initRepo();
    const bad = await cli(repo, ["new", "--type", "text", "--ref", "inline", "--title", "T", "--base", "nope"], "x");
    expect(bad.code).toBe(3);
    expect(bad.err).toContain("nope");
    expect(await listJobs(project)).toEqual([]);
    const viaArg = await cli(repo, ["new", "--input-stdin"], "do it --base nope\n");
    expect(viaArg.code).toBe(3);
    const good = await cli(repo, ["new", "--type", "text", "--ref", "inline", "--title", "T", "--base", "main"], "x");
    expect(good.code).toBe(0);
  });

  it("usage errors exit 2: missing flags, bad type, empty content", async () => {
    const { repo } = await initRepo();
    expect((await cli(repo, ["new"], "x")).code).toBe(2);
    expect((await cli(repo, ["new", "--type", "pdf", "--ref", "r", "--title", "t"], "x")).code).toBe(2);
    expect((await cli(repo, ["new", "--type", "text", "--ref", "r", "--title", "t"], "  \n")).code).toBe(2);
    expect((await cli(repo, ["new", "--bogus"], "x")).code).toBe(2);
  });

  it("without vost init it exits 4", async () => {
    const repo = makeRepo();
    expect((await cli(repo, ["new", "--type", "text", "--ref", "r", "--title", "t"], "x")).code).toBe(4);
    void createJob;
  });
});
