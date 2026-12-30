import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/exec.js";
import { findProject } from "../src/paths.js";
import { VostError } from "../src/errors.js";
import { git, makeRepo, tmpDir } from "./helpers.js";

describe("findProject", () => {
  it("returns the main checkout when called from a linked worktree", async () => {
    const repo = makeRepo("vost-main-");
    const wt = join(tmpDir("vost-wt-"), "feature-x");
    git(repo, "worktree", "add", "-q", "-b", "feature/x", wt);
    const p = await findProject(wt);
    expect(p.root).toBe(repo);
    expect(p.vostDir).toBe(join(repo, ".vost"));
    expect(p.jobsDir).toBe(join(repo, ".vost", "jobs"));
    expect(p.name).toBe(repo.split("/").pop());
  });

  it("works from a subdirectory of the main checkout", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    expect((await findProject(join(repo, "a", "b"))).root).toBe(repo);
  });

  it("findProject fails with exit code 3 outside a git repository", async () => {
    const dir = tmpDir("vost-nogit-");
    const err = await findProject(dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VostError);
    expect((err as VostError).exitCode).toBe(3);
  });
});

describe("run", () => {
  it("run passes an argument containing $(touch x) literally", async () => {
    const dir = tmpDir();
    const r = await run("echo", ["$(touch x)"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("$(touch x)");
    expect(existsSync(join(dir, "x"))).toBe(false);
  });

  it("reports a spawn error for a missing binary", async () => {
    const r = await run("vost-no-such-binary", [], { cwd: tmpDir() });
    expect(r.code).toBeNull();
    expect(r.spawnError).toBeTruthy();
  });

  it("kills the process at the timeout", async () => {
    const r = await run("sleep", ["30"], { cwd: tmpDir(), timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
  });

  it("feeds input on stdin", async () => {
    const r = await run("cat", [], { cwd: tmpDir(), input: "hello" });
    expect(r.stdout).toBe("hello");
  });

});
