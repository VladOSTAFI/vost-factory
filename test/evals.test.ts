import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "evals");
const cases = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "results");

describe("plugin evals", () => {
  it("has the three Phase 3 cases, each with a prompt and a grader", () => {
    expect(cases.map((c) => c.name).sort()).toEqual([
      "brainstorming-asks-before-designing-when-the-goal-is-unclear",
      "no-project-file-changes-before-the-second-approval",
      "the-plan-contains-a-valid-vost-slices-block",
    ]);
    for (const c of cases) {
      expect(existsSync(join(dir, c.name, "prompt.md")), c.name).toBe(true);
      const graders = readdirSync(join(dir, c.name, "graders")).filter((f) => f.endsWith(".md"));
      expect(graders.length, c.name).toBeGreaterThan(0);
      for (const g of graders) expect(readFileSync(join(dir, c.name, "graders", g), "utf8")).toMatch(/^---\ntype: llm\n/);
    }
  });
});
