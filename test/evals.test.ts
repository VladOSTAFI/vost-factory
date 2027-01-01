import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveModels } from "../src/settings.js";

const root = join(import.meta.dirname, "..");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const dir = join(import.meta.dirname, "..", "evals");
const cases = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "results");

const PHASE3 = [
  "brainstorming-asks-before-designing-when-the-goal-is-unclear",
  "no-project-file-changes-before-the-second-approval",
  "the-plan-contains-a-valid-vost-slices-block",
];
const reviewCases = cases.filter((c) => c.name.startsWith("review-")).map((c) => c.name);

/** The files whose change must be re-checked by the review evals, and the resolved default reviewer models. */
function guardedHashes(): Record<string, string> {
  const files = [
    ...readdirSync(join(root, "agents")).filter((f) => /^reviewer-.*\.md$/.test(f)).map((f) => `agents/${f}`),
    "src/commands/review-start.ts",
    "src/prompts/reviewer.ts",
    "src/reviewRules.ts",
    "src/reviews.ts",
  ].sort();
  const hashes: Record<string, string> = {};
  for (const f of files) hashes[f] = sha(readFileSync(join(root, f), "utf8"));
  const m = resolveModels(parseConfig({ schemaVersion: 1, checks: [{ name: "t", run: "true" }] }));
  hashes.models = sha(JSON.stringify({ reviewerCode: m.reviewerCode, reviewerSecurity: m.reviewerSecurity, reviewerUi: m.reviewerUi }));
  return hashes;
}

describe("plugin evals", () => {
  it("has the three Phase 3 cases and ten review cases, each with a prompt and an llm grader", () => {
    expect(cases.map((c) => c.name).sort()).toEqual([...PHASE3, ...reviewCases].sort());
    expect(reviewCases).toHaveLength(10);
    for (const c of cases) {
      const caseDir = join(dir, c.name);
      if (existsSync(join(caseDir, "case.yaml"))) {
        const yaml = readFileSync(join(caseDir, "case.yaml"), "utf8");
        expect(yaml, c.name).toMatch(/^\s+prompt: /m);
        expect(yaml, c.name).toMatch(/^\s+- type: llm$/m);
        continue;
      }
      expect(existsSync(join(caseDir, "prompt.md")), c.name).toBe(true);
      const graders = readdirSync(join(caseDir, "graders")).filter((f) => f.endsWith(".md"));
      expect(graders.length, c.name).toBeGreaterThan(0);
      for (const g of graders) expect(readFileSync(join(caseDir, "graders", g), "utf8")).toMatch(/^---\ntype: llm\n/);
    }
  });

  it("plants 8 defects and 2 clean changes, split over the two reviewers", () => {
    const yaml = (n: string) => readFileSync(join(dir, n, "case.yaml"), "utf8");
    expect(reviewCases.filter((n) => yaml(n).includes("planted-defect"))).toHaveLength(8);
    expect(reviewCases.filter((n) => /tags: .*\bclean\b/.test(yaml(n)))).toHaveLength(2);
    for (const n of reviewCases) {
      const reviewer = yaml(n).match(/vost:reviewer-(code|security)/)?.[1];
      expect(reviewer, n).toBeDefined();
      expect(existsSync(join(dir, n, "scaffold.sh")), n).toBe(true);
    }
  });

  it("has a baseline entry per review case", () => {
    const baseline = JSON.parse(readFileSync(join(dir, "review-baseline.json"), "utf8")) as { cases: Record<string, unknown> };
    expect(Object.keys(baseline.cases).sort()).toEqual([...reviewCases].sort());
  });

  it("guards src/commands/review-start.ts (the reviewer-selection glue)", () => {
    expect(Object.keys(guardedHashes())).toContain("src/commands/review-start.ts");
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "review-guard.json"), "utf8")).hashes)).toContain("src/commands/review-start.ts");
    expect(readFileSync(join(root, "scripts/review-evals.mjs"), "utf8")).toContain('"src/commands/review-start.ts"');
  });

  it("guards the reviewer files, prompts, selection code and default models (run `node scripts/review-evals.mjs accept` after a change)", () => {
    const guard = JSON.parse(readFileSync(join(dir, "review-guard.json"), "utf8")) as { verified: boolean; hashes: Record<string, string> };
    if (!guard.verified) console.warn("WARNING: evals/review-guard.json is unverified: the review evals have not been run against these reviewer files.");
    expect(guardedHashes()).toEqual(guard.hashes);
  });

  it.each(reviewCases)("scaffold of %s works in a directory whose path contains a space", (name) => {
    const outer = mkdtempSync(join(tmpdir(), "vost outer "));
    const cwd = mkdtempSync(join(outer, "vost eval "));
    try {
      const r = spawnSync("bash", [join(dir, name, "scaffold.sh")], { cwd, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const git = (...args: string[]) => spawnSync("git", ["-C", join(cwd, "repo"), ...args], { encoding: "utf8" });
      expect(git("rev-parse", "--verify", "main").status).toBe(0);
      expect(git("rev-parse", "--verify", "feature/eval").status).toBe(0);
      for (const f of ["design.md", "plan.md", "ledger.md"]) expect(existsSync(join(cwd, ".vost-job", f)), f).toBe(true);
      expect(readdirSync(outer)).toEqual([basename(cwd)]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
