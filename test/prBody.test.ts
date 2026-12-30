import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobDir, updateJob } from "../src/job/store.js";
import { escapeMentions, ledgerNotes, prBody, prTitle } from "../src/prBody.js";
import { cleanupAfterEach, makeProject } from "./factory.js";

cleanupAfterEach();

const LEDGER = (root: string, id: string) => `# Preflight
Task 0: Ruling: not about any slice
# Slice 1: s1
Task 1: done (commits a..b)
Task 1: Ruling: use RFC 4180 quoting
Task 2: minor (deferred): rename helper
# Slice 2: s2
Task 1: Ruling: stream rows, hi @octocat and @acme/core
Task 1: Ruling: see ${root}/.vost/jobs/${id}/slices/2 and /Users/someone/secret.txt

## Review round 1: minor findings, not fixed

- slice 1, minor: src/a.ts:3: typo in a comment
- slice 2, minor: src/b.ts: long line
`;

describe("prTitle", () => {
  it("prefixes the ticket, or is only the slice title", async () => {
    const t = await makeProject();
    const slice = t.job.slices[0]!;
    expect(prTitle(t.project, t.job, slice)).toBe("s1");
    const withTicket = { ...t.job, source: { ...t.job.source, type: "linear" as const, ref: "https://linear.app/x/issue/ENG-123/y", ticket: "ENG-123" } };
    expect(prTitle(t.project, withTicket, { ...slice, title: "CSV serializer" })).toBe("ENG-123: CSV serializer");
  });
});

describe("prTitle scrubbing", () => {
  it("a slice title with the job ID, a local path or a mention never reaches the title", async () => {
    const t = await makeProject();
    const title = prTitle(t.project, t.job, { ...t.job.slices[0]!, title: `fix ${t.job.id} in ${t.project.root}/x for @octocat` });
    expect(title).not.toContain(t.job.id);
    expect(title).not.toContain(t.project.root);
    expect(title).not.toMatch(/@[A-Za-z]/);
  });
});

describe("prBody", () => {
  it("the body contains neither the job ID, nor .vost, nor an absolute local path", async () => {
    const t = await makeProject();
    writeFileSync(join(jobDir(t.project, t.job.id), "ledger.md"), LEDGER(t.project.root, t.job.id));
    const job = await t.reload();
    for (const s of job.slices) {
      const body = await prBody(t.project, job, s);
      expect(body).not.toContain(job.id);
      expect(body).not.toContain(".vost");
      expect(body).not.toContain(t.project.root);
      expect(body).not.toMatch(/\/Users\//);
    }
  });

  it("decisions are listed only in the PR of the slice they belong to", async () => {
    const t = await makeProject();
    writeFileSync(join(jobDir(t.project, t.job.id), "ledger.md"), LEDGER(t.project.root, t.job.id));
    const job = await t.reload();
    const one = await prBody(t.project, job, job.slices[0]!);
    const two = await prBody(t.project, job, job.slices[1]!);
    expect(one).toContain("use RFC 4180 quoting");
    expect(one).toContain("rename helper");
    expect(one).toContain("typo in a comment");
    expect(one).not.toContain("stream rows");
    expect(one).not.toContain("long line");
    expect(one).not.toContain("not about any slice");
    expect(two).toContain("stream rows");
    expect(two).toContain("long line");
    expect(two).not.toContain("RFC 4180");
    expect(two).not.toContain("typo in a comment");
  });

  it("text from the ledger cannot mention a GitHub user: @name is escaped", async () => {
    const t = await makeProject();
    writeFileSync(join(jobDir(t.project, t.job.id), "ledger.md"), LEDGER(t.project.root, t.job.id));
    const job = await t.reload();
    const body = await prBody(t.project, job, job.slices[1]!);
    expect(body).not.toMatch(/@[A-Za-z0-9_]/);
    expect(body).toContain("@‍octocat");
    expect(body).toContain("@‍acme/core");
    expect(escapeMentions("a@b.c @x")).toBe("a@‍b.c @‍x");
  });

  it("links the requirements only for Linear, and lists the recorded checks", async () => {
    const t = await makeProject();
    expect(await prBody(t.project, t.job, t.job.slices[0]!)).not.toContain("## Requirements");
    const job = await updateJob(t.project, t.job.id, (j) => ({ ...j, source: { ...j.source, type: "linear", ref: "https://linear.app/x/issue/ENG-1/y", ticket: "ENG-1" } }));
    const body = await prBody(t.project, job, job.slices[0]!);
    expect(body).toContain("## Requirements\n\n[ENG-1](https://linear.app/x/issue/ENG-1/y)");
    expect(body).toContain("No check results were recorded.");
  });

  it("ledgerNotes ends a slice at any other heading", () => {
    expect(ledgerNotes("# Slice 1: a\nRuling: x\n## Other\nRuling: y\n", 1).rulings).toEqual(["Ruling: x"]);
  });
});
