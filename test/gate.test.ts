import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { baseline } from "../src/baseline.js";
import { gate, gateValid } from "../src/gate.js";
import { createJob } from "../src/job/store.js";
import { approveJob } from "../src/job/approvals.js";
import { resolveJob as resolveForApprove } from "../src/job/store.js";
import type { Project as ApproveProject } from "../src/paths.js";

/** The real entry point of `vost approve`, by reference. */
const approve = async (project: ApproveProject, ref: string) => (await approveJob(project, await resolveForApprove(project, ref))).job;
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";

cleanupAfterEach();

/** Prepares slice 1 under a green config, then switches the main checkout to `config`. */
async function prepared(config = baseConfig()) {
  const p = await makeProject(baseConfig(), 1);
  const slice = await prepareSlice(p.project, p.job, 1);
  writeFileSync(join(p.repo, ".vost", "config.json"), JSON.stringify(config));
  return { ...p, dir: worktreePath(p.project, slice) };
}

function commitFile(dir: string, file: string, text = "x\n") {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", `change ${file}`);
}

const WORKFLOW = ".github/workflows/ci.yml";

describe("gate", () => {
  it("passes, records the result and writes the logs", async () => {
    const { project, job, reload } = await prepared();
    const r = await gate(project, await reload(), 1);
    expect(r.verdict).toBe("pass");
    const after = await reload();
    expect(after.slices[0]).toMatchObject({ state: "passed", gate: { verdict: "pass", commit: r.commit } });
    const dir = join(project.jobsDir, job.id, "slices", "1");
    expect(existsSync(join(dir, "gate-1.json"))).toBe(true);
    expect(existsSync(join(dir, "gate-1.log"))).toBe(true);
    expect(gateValid(after.slices[0]!, r.configSha256)).toBe(true);
  });

  it("reads the config from the main checkout even when the branch has its own .vost/config.json", async () => {
    const { project, dir, reload } = await prepared(baseConfig({ checks: [{ name: "strict", run: "test -f required.txt", timeoutSec: 30 }] }));
    commitFile(dir, ".vost/config.json", JSON.stringify(baseConfig({ checks: [{ name: "weak", run: "true", timeoutSec: 30 }] })));
    const r = await gate(project, await reload(), 1);
    expect(r.verdict).toBe("fail");
    expect(r.checks.map((c) => c.name)).toEqual(["strict"]);
  });

  it("skips a check whose paths the slice did not touch, runs one whose paths it did, in its cwd", async () => {
    const { project, dir, reload } = await prepared(
      baseConfig({
        checks: [
          { name: "web-test", run: "test -f marker.txt", timeoutSec: 30, cwd: "apps/web", paths: ["apps/web/**"] },
          { name: "api-test", run: "exit 1", timeoutSec: 30, cwd: "apps/api", paths: ["apps/api/**"] },
        ],
      }),
    );
    commitFile(dir, "apps/web/marker.txt");
    const r = await gate(project, await reload(), 1);
    expect(r.checks.map((c) => [c.name, c.outcome])).toEqual([
      ["web-test", "pass"],
      ["api-test", "skipped"],
    ]);
    expect(r.verdict).toBe("pass");
    commitFile(dir, "apps/api/x.py");
    const again = await gate(project, await reload(), 1);
    expect(again.checks.map((c) => c.outcome)).toEqual(["pass", "fail"]);
    expect(again.verdict).toBe("fail");
  });

  it("refuses a worktree with uncommitted changes", async () => {
    const { project, dir, reload } = await prepared();
    writeFileSync(join(dir, "wip.txt"), "wip\n");
    await expect(gate(project, await reload(), 1)).rejects.toThrow(/uncommitted changes/);
  });

  it("a PASS stays valid when only a non-gate setting changes, and not when checks change", async () => {
    const { project, repo, reload } = await prepared();
    await gate(project, await reload(), 1);
    const s = (await reload()).slices[0]!;
    const hashes = async () => (({ gateSha256, sha256 }) => [gateSha256, sha256] as const)(await loadConfig(project));
    writeFileSync(join(repo, ".vost", "config.json"), JSON.stringify(baseConfig({ taskReview: "never" })));
    const [g1, l1] = await hashes();
    expect(gateValid(s, g1, l1)).toBe(true);
    writeFileSync(join(repo, ".vost", "config.json"), JSON.stringify(baseConfig({ checks: [{ name: "x", run: "true", timeoutSec: 30 }] })));
    const [g2, l2] = await hashes();
    expect(gateValid(s, g2, l2)).toBe(false);
  });

  it("a new commit, a new parent or a new config makes the result invalid", async () => {
    const { project, reload } = await prepared();
    const r = await gate(project, await reload(), 1);
    const s = (await reload()).slices[0]!;
    expect(gateValid(s, r.configSha256)).toBe(true);
    expect(gateValid({ ...s, headCommit: "f".repeat(40) }, r.configSha256)).toBe(false);
    expect(gateValid({ ...s, parentCommit: "f".repeat(40) }, r.configSha256)).toBe(false);
    expect(gateValid(s, "other-config")).toBe(false);
    expect(gateValid({ ...s, gate: null }, r.configSha256)).toBe(false);
  });

  it("FAIL on a non-zero exit, then blocked on a misspelled command", async () => {
    const { project, repo, reload } = await prepared(baseConfig({ checks: [{ name: "t", run: "test -f ok.txt", timeoutSec: 30 }] }));
    const r = await gate(project, await reload(), 1);
    expect(r.verdict).toBe("fail");
    expect((await reload()).slices[0]).toMatchObject({ state: "building", gate: { verdict: "fail" } });
    writeFileSync(
      join(repo, ".vost", "config.json"),
      JSON.stringify(baseConfig({ checks: [{ name: "t", run: "nonexistent-tool-xyz --go", timeoutSec: 30 }] })),
    );
    const b = await gate(project, await reload(), 1);
    expect(b.verdict).toBe("blocked");
    const job = await reload();
    expect(job.state).toBe("blocked");
    expect(readFileSync(join(project.jobsDir, job.id, "blocked.md"), "utf8")).toContain("t");
  });

  it("an added, changed, deleted or renamed protected file blocks the job and names the path", async () => {
    for (const kind of ["added", "changed", "deleted", "renamed"] as const) {
      const p = await makeProject(baseConfig(), 1);
      if (kind !== "added") {
        mkdirSync(join(p.repo, ".github/workflows"), { recursive: true });
        writeFileSync(join(p.repo, WORKFLOW), "a: 1\n");
        git(p.repo, "add", "-A");
        git(p.repo, "commit", "-q", "-m", "workflow");
      }
      const slice = await prepareSlice(p.project, p.job, 1);
      const dir = worktreePath(p.project, slice);
      if (kind === "added") commitFile(dir, WORKFLOW, "a: 1\n");
      if (kind === "changed") commitFile(dir, WORKFLOW, "a: 2\n");
      if (kind === "deleted") {
        git(dir, "rm", "-q", WORKFLOW);
        git(dir, "commit", "-q", "-m", "rm");
      }
      if (kind === "renamed") {
        mkdirSync(join(dir, "docs"), { recursive: true });
        git(dir, "mv", WORKFLOW, "docs/ci.yml");
        git(dir, "commit", "-q", "-m", "mv");
      }
      const r = await gate(p.project, await p.reload(), 1);
      expect(r.verdict, kind).toBe("blocked");
      expect(r.protectedChanges, kind).toContain(WORKFLOW);
      expect((await p.reload()).state, kind).toBe("blocked");
      expect(readFileSync(join(p.project.jobsDir, p.job.id, "blocked.md"), "utf8")).toContain(WORKFLOW);
    }
  });

  it("approving a protected change through vost approve lets the gate pass; editing that file again blocks it", async () => {
    const { project, repo, dir, job, reload } = await prepared();
    commitFile(dir, WORKFLOW, "a: 1\n");
    expect((await gate(project, await reload(), 1)).verdict).toBe("blocked");

    const out: string[] = [];
    expect(await main(["approve", job.id], { cwd: repo, out: (s) => out.push(s), err: () => {} })).toBe(0);
    expect(out.join("")).toContain(WORKFLOW);
    const approved = await reload();
    expect(approved.state).toBe("building");
    expect(approved.allowedProtected).toEqual([{ path: WORKFLOW, blobSha: git(dir, "rev-parse", `HEAD:${WORKFLOW}`) }]);
    expect((await gate(project, approved, 1)).verdict).toBe("pass");

    commitFile(dir, WORKFLOW, "a: 2\n");
    const again = await gate(project, await reload(), 1);
    expect(again.verdict).toBe("blocked");
    expect(again.protectedChanges).toEqual([WORKFLOW]);
  });

  it("vost approve on a job blocked for another reason is refused", async () => {
    const { project, job, reload } = await prepared(baseConfig({ checks: [{ name: "t", run: "nonexistent-tool-xyz", timeoutSec: 30 }] }));
    expect((await gate(project, await reload(), 1)).verdict).toBe("blocked");
    await expect(approve(project, job.id)).rejects.toThrow(/not by a protected change/);
  });

  it("a check that modifies tracked files blocks the job and names them", async () => {
    const { project, reload } = await prepared(baseConfig({ checks: [{ name: "gen", run: "echo changed > README.md", timeoutSec: 30 }] }));
    const r = await gate(project, await reload(), 1);
    expect(r.verdict).toBe("blocked");
    const job = await reload();
    expect(job.state).toBe("blocked");
    expect(readFileSync(join(project.jobsDir, job.id, "blocked.md"), "utf8")).toContain("README.md");
  });

  it("exit codes: PASS 0, FAIL 1, blocked 4", async () => {
    const run = (cwd: string, id: string) => main(["gate", id, "1"], { cwd, out: () => {}, err: () => {} });
    const a = await prepared();
    expect(await run(a.repo, a.job.id)).toBe(0);
    const b = await prepared(baseConfig({ checks: [{ name: "t", run: "exit 1", timeoutSec: 30 }] }));
    expect(await run(b.repo, b.job.id)).toBe(1);
    const c = await prepared(baseConfig({ checks: [{ name: "t", run: "nonexistent-tool-xyz", timeoutSec: 30 }] }));
    expect(await run(c.repo, c.job.id)).toBe(4);
  });

  it("finds the project when run from inside the worktree", async () => {
    const { dir, job } = await prepared();
    const out: string[] = [];
    expect(await main(["gate", job.id, "1", "--json"], { cwd: dir, out: (s) => out.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(out.join("")).verdict).toBe("pass");
  });
});

describe("baseline", () => {
  it("a red baseline blocks the job before slice 1 is built", async () => {
    const { project, job, reload } = await makeProject(baseConfig({ checks: [{ name: "t", run: "exit 1", timeoutSec: 30 }] }));
    await expect(prepareSlice(project, job, 1)).rejects.toThrow(/baseline/);
    expect((await reload()).state).toBe("blocked");
    expect(existsSync(worktreePath(project, job.slices[0]!))).toBe(false);
  });

  it("is cached by base commit and config hash", async () => {
    const { project, repo, job } = await makeProject(baseConfig({ checks: [{ name: "once", run: "echo run >> ../.baseline-count; true", timeoutSec: 30 }] }));
    const a = await baseline(project, job);
    const b = await baseline(project, job);
    expect(a.verdict).toBe("pass");
    expect(b).toEqual(a);
    const count = join(repo, "..", ".worktrees-" + project.name, ".baseline-count");
    expect(readFileSync(count, "utf8").trim().split("\n")).toHaveLength(1);
    writeFileSync(join(repo, "new.txt"), "n\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "next");
    await baseline(project, job);
    expect(readFileSync(count, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("two concurrent baselines for different jobs both get a correct result", async () => {
    const p = await makeProject(baseConfig({ checks: [{ name: "slow", run: "sleep 1; test -f README.md", timeoutSec: 30 }] }));
    const other = await createJob(p.project, { title: "Other job", source: { type: "text", ref: "inline", sha256: "b".repeat(64) }, base: "main" });
    const [a, b] = await Promise.all([baseline(p.project, p.job), baseline(p.project, other)]);
    expect(a.verdict).toBe("pass");
    expect(b.verdict).toBe("pass");
    expect((await p.reload()).state).toBe("building");
  }, 20_000);

  it("a red baseline is not cached: making the checks green without a new commit passes on retry", async () => {
    const p = await makeProject(baseConfig({ checks: [{ name: "flaky", run: "test -f ../.flag", timeoutSec: 30 }] }));
    const flag = join(p.repo, "..", ".worktrees-" + p.project.name, ".flag");
    mkdirSync(join(flag, ".."), { recursive: true });
    expect((await baseline(p.project, p.job)).verdict).toBe("fail");
    writeFileSync(flag, "ok\n");
    expect((await baseline(p.project, p.job)).verdict).toBe("pass");
  });
});
