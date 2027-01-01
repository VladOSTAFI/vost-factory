import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repo = join(import.meta.dirname, "..");

/** A temp copy with the script and a baseline of the given rates (the script works relative to its own location). */
function sandbox(baseline: Record<string, number | null>) {
  const root = mkdtempSync(join(tmpdir(), "review-evals-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "evals"));
  cpSync(join(repo, "scripts", "review-evals.mjs"), join(root, "scripts", "review-evals.mjs"));
  const cases = Object.fromEntries(Object.entries(baseline).map(([k, rate]) => [k, { runs: rate === null ? null : 3, detected: rate === null ? null : Math.round(rate * 3), rate }]));
  writeFileSync(join(root, "evals", "review-baseline.json"), JSON.stringify({ _comment: "x", cases }));
  return root;
}
const run = (root: string, ...args: string[]) => spawnSync("node", [join(root, "scripts", "review-evals.mjs"), ...args], { cwd: root, encoding: "utf8" });
function results(root: string, cases: Record<string, boolean[]>) {
  const file = join(root, "r.json");
  writeFileSync(file, JSON.stringify({ cases: Object.entries(cases).map(([name, runs]) => ({ name, runs: runs.map((passed) => ({ passed })) })) }));
  return file;
}
const baseline = (root: string) => JSON.parse(readFileSync(join(root, "evals", "review-baseline.json"), "utf8")).cases;

describe("review-evals script", () => {
  it("record refuses a case with fewer than 3 runs", () => {
    const root = sandbox({ "review-a": null });
    const r = run(root, "record", results(root, { "review-a": [true, true] }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/at least 3 runs/);
    expect(baseline(root)["review-a"].rate).toBeNull();
  });

  it("record refuses a results file in which no case detected anything", () => {
    const root = sandbox({ "review-a": null, "review-b": null });
    const r = run(root, "record", results(root, { "review-a": [false, false, false], "review-b": [false, false, false] }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/--scaffold/);
    expect(baseline(root)["review-a"].rate).toBeNull();
  });

  it("record writes runs, detected and rate", () => {
    const root = sandbox({ "review-a": null });
    const r = run(root, "record", results(root, { "review-a": [true, true, false] }));
    expect(r.status).toBe(0);
    expect(baseline(root)["review-a"]).toEqual({ runs: 3, detected: 2, rate: 2 / 3 });
  });

  it("compare exits 1 when a rate falls below the baseline", () => {
    const root = sandbox({ "review-a": 1 });
    const r = run(root, "compare", results(root, { "review-a": [true, true, false] }));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/review-a/);
  });

  it("compare passes on an equal or higher rate and skips a null baseline", () => {
    const root = sandbox({ "review-a": 2 / 3, "review-b": null });
    const r = run(root, "compare", results(root, { "review-a": [true, true, true], "review-b": [false, false, false] }));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/review-b.*no baseline/);
  });

  it("accept --unverified is refused once a baseline rate is filled", () => {
    const root = sandbox({ "review-a": 1 });
    const r = run(root, "accept", "--unverified");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unverified/);
  });

  it("accept without --unverified is refused while the baseline is empty, and explains how to fill it", () => {
    const root = sandbox({ "review-a": null });
    const r = run(root, "accept", results(root, { "review-a": [true, true, true] }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/--unverified/);
  });
});
