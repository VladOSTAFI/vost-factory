import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findProject } from "../src/paths.js";
import { createJob, listJobs, resolveJob, updateJob } from "../src/job/store.js";
import { withLock } from "../src/lock.js";
import { makeRepo } from "./helpers.js";

const renameControl = vi.hoisted(() => ({ fail: false }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (a: string, b: string) => {
      if (renameControl.fail) throw new Error("simulated crash before rename");
      return real.rename(a, b);
    },
  };
});

const SHA = "a".repeat(64);
const source = { type: "text" as const, ref: "inline", sha256: SHA };

async function setup() {
  return findProject(makeRepo());
}

describe("job store", () => {
  it("two concurrent createJob calls get different IDs", async () => {
    const project = await setup();
    const jobs = await Promise.all([
      createJob(project, { title: "Export CSV", source, base: "main" }),
      createJob(project, { title: "Export CSV", source, base: "main" }),
      createJob(project, { title: "Other", source, base: "main" }),
    ]);
    const ids = jobs.map((j) => j.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.map((i) => i.slice(0, 3)).sort()).toEqual(["001", "002", "003"]);
    expect(await listJobs(project)).toHaveLength(3);
  });

  it("a crash between temp write and rename leaves the old job.json intact", async () => {
    const project = await setup();
    const job = await createJob(project, { title: "Export CSV", source, base: "main" });
    const file = join(project.jobsDir, job.id, "job.json");
    const before = readFileSync(file, "utf8");

    renameControl.fail = true;
    await expect(updateJob(project, job.id, (j) => ({ ...j, title: "changed" }))).rejects.toThrow("simulated crash");
    renameControl.fail = false;

    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(join(project.jobsDir, job.id)).filter((f) => f.includes(".tmp"))).toEqual([]);
    // the lock was released, so the next update works
    expect((await updateJob(project, job.id, (j) => ({ ...j, title: "ok" }))).title).toBe("ok");
  });

  it("resolveJob finds the same job by 003-export-csv, ENG-123 and feature/ENG-123-serializer", async () => {
    const project = await setup();
    await createJob(project, { title: "One", source, base: "main" });
    await createJob(project, { title: "Two", source, base: "main" });
    const job = await createJob(project, {
      title: "Export CSV",
      source: { ...source, type: "linear", ref: "https://linear.app/acme/issue/ENG-123", ticket: "ENG-123" },
      base: "main",
    });
    expect(job.id).toBe("003-export-csv");
    await updateJob(project, job.id, (j) => ({
      ...j,
      slices: [
        {
          n: 1,
          title: "Serializer",
          branch: "feature/ENG-123-serializer",
          worktree: "../.worktrees-x/feature/ENG-123-serializer",
          surfaces: [],
          parentCommit: null,
          headCommit: null,
          state: "pending",
          attempt: 0,
          gateLog: null,
          extraRounds: 0,
          gate: null,
          pr: null,
        },
      ],
    }));
    for (const ref of ["003-export-csv", "ENG-123", "eng-123", "feature/ENG-123-serializer"]) {
      expect((await resolveJob(project, ref)).id).toBe("003-export-csv");
    }
    await expect(resolveJob(project, "nope")).rejects.toThrow(/no job matches/);
    await expect(resolveJob(project, "../../etc")).rejects.toThrow(/invalid job reference/);
  });

  it("resolveJob lists candidates when a ticket has two unfinished jobs", async () => {
    const project = await setup();
    const src = { ...source, type: "linear" as const, ticket: "ENG-9" };
    const a = await createJob(project, { title: "First", source: src, base: "main" });
    const b = await createJob(project, { title: "Second", source: src, base: "main" });
    await expect(resolveJob(project, "ENG-9")).rejects.toThrow(new RegExp(`${a.id}[\\s\\S]*${b.id}`));
    await updateJob(project, a.id, (j) => ({ ...j, state: "cancelled" }));
    expect((await resolveJob(project, "ENG-9")).id).toBe(b.id);
  });

  it("appends an event only when the state changes", async () => {
    const project = await setup();
    const job = await createJob(project, { title: "X", source, base: "main" });
    await updateJob(project, job.id, (j) => ({ ...j, title: "Y" }));
    await updateJob(project, job.id, (j) => ({ ...j, state: "design_review" }));
    const lines = readFileSync(join(project.jobsDir, job.id, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.from, l.to])).toEqual([
      [null, "design"],
      ["design", "design_review"],
    ]);
  });

  it("rejects an invalid job.json written by a change", async () => {
    const project = await setup();
    const job = await createJob(project, { title: "X", source, base: "main" });
    await expect(updateJob(project, job.id, (j) => ({ ...j, state: "bogus" as never }))).rejects.toThrow();
    await expect(updateJob(project, job.id, (j) => ({ ...j, id: "999-evil" }))).rejects.toThrow(/id/);
  });
});

describe("lock", () => {
  it("breaks a lock whose process is gone", async () => {
    const project = await setup();
    const file = join(project.vostDir, "x.lock");
    await withLock(file, async () => {}); // creates .vost
    writeFileSync(file, "2147483646\n");
    let ran = false;
    await withLock(file, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("times out on a lock held by a live process", async () => {
    const project = await setup();
    const file = join(project.vostDir, "y.lock");
    await withLock(file, async () => {});
    writeFileSync(file, `${process.pid}\n`);
    await expect(withLock(file, async () => {}, { timeoutMs: 100 })).rejects.toThrow(/held by pid/);
  });
});
