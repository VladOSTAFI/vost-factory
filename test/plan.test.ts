import { describe, expect, it } from "vitest";
import { parsePlan, planHeader, taskText, type ParsedPlan, type PlanError } from "../src/plan/parse.js";
import { FAST_PLAN, STACK_PLAN, VALID_PLAN } from "./fixtures.js";

const slicesBlock = (json: string) => `\n## Slices\n\n\`\`\`vost-slices\n${json}\n\`\`\`\n`;
const tasks = (...n: number[]) => n.map((i) => `### Task ${i}: T${i}\n`).join("\n");
const messages = (r: ParsedPlan | PlanError[]) => (Array.isArray(r) ? r.map((e) => e.message).join("\n") : "");
const slice = (n: number, ts: number[], branch = `feature/s${n}`) =>
  `{ "n": ${n}, "title": "S${n}", "branch": "${branch}", "tasks": [${ts.join(",")}] }`;

describe("parsePlan", () => {
  it("accepts a valid plan and returns slices and tasks", () => {
    const r = parsePlan(STACK_PLAN) as ParsedPlan;
    expect(r.slices.map((s) => s.n)).toEqual([1, 2]);
    expect(r.slices[1]!.surfaces).toEqual(["ui"]);
    expect(r.tasks.map((t) => [t.n, t.slice])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect(Array.isArray(parsePlan(VALID_PLAN))).toBe(false);
  });

  it("refuses a task that belongs to no slice or to two slices", () => {
    const none = parsePlan(tasks(1, 2) + slicesBlock(`[${slice(1, [1])}]`));
    expect(messages(none)).toMatch(/task 2 belongs to no slice/);
    const two = parsePlan(tasks(1, 2) + slicesBlock(`[${slice(1, [1, 2])}, ${slice(2, [2])}]`));
    expect(messages(two)).toMatch(/task 2 belongs to two slices/);
  });

  it("refuses slice numbers that are not 1..n", () => {
    const gap = parsePlan(tasks(1, 2) + slicesBlock(`[${slice(1, [1])}, ${slice(3, [2])}]`));
    expect(messages(gap)).toMatch(/1\.\.2/);
    const zero = parsePlan(tasks(1) + slicesBlock(`[${slice(0, [1])}]`));
    expect(Array.isArray(zero)).toBe(true);
  });

  it("refuses a slice whose task depends on a later slice", () => {
    const md = `### Task 1: A\n**Depends on:** Task 2\n\n### Task 2: B\n` + slicesBlock(`[${slice(1, [1])}, ${slice(2, [2])}]`);
    expect(messages(parsePlan(md))).toMatch(/task 1 \(slice 1\) depends on task 2 in a later slice \(2\)/);
  });

  it("allows dependencies on the same or a lower slice", () => {
    const md = `### Task 1: A\n\n### Task 2: B\nDepends on: Task 1\n` + slicesBlock(`[${slice(1, [1, 2])}]`);
    expect(Array.isArray(parsePlan(md))).toBe(false);
  });

  it("refuses a dependency on a task that does not exist", () => {
    const md = `### Task 1: A\nDepends on: Task 9\n` + slicesBlock(`[${slice(1, [1])}]`);
    expect(messages(parsePlan(md))).toMatch(/task 9, which does not exist/);
  });

  it("ignores task headings inside code fences (the plan format's own examples)", () => {
    const md = "```markdown\n### Task 7: example\n```\n\n" + tasks(1) + slicesBlock(`[${slice(1, [1])}]`);
    expect(Array.isArray(parsePlan(md))).toBe(false);
  });

  it("refuses a missing, duplicated or malformed vost-slices block", () => {
    expect(messages(parsePlan(tasks(1)))).toMatch(/no ```vost-slices block/);
    const twice = tasks(1) + slicesBlock(`[${slice(1, [1])}]`) + slicesBlock(`[${slice(1, [1])}]`);
    expect(messages(parsePlan(twice))).toMatch(/more than one/);
    expect(messages(parsePlan(tasks(1) + slicesBlock("[{"))) ).toMatch(/not valid JSON/);
    expect(messages(parsePlan(tasks(1) + slicesBlock('[{"n":1,"title":"x","branch":"b","tasks":[1],"surfaces":["db"]}]')))).toMatch(/surfaces/);
  });

  it("refuses two slices with the same branch and a task listed but never defined", () => {
    const same = parsePlan(tasks(1, 2) + slicesBlock(`[${slice(1, [1], "feature/a")}, ${slice(2, [2], "feature/a")}]`));
    expect(messages(same)).toMatch(/same branch/);
    expect(messages(parsePlan(tasks(1) + slicesBlock(`[${slice(1, [1, 4])}]`)))).toMatch(/task 4, which has no/);
  });
});

describe("taskText and planHeader", () => {
  const md = [
    "# Plan",
    "",
    "> **For agentic workers:** use the skill.",
    "",
    "Goal: export.",
    "",
    "## Slices",
    "",
    "```vost-slices",
    "[]",
    "```",
    "",
    "## Tasks",
    "",
    "### Task 1: One",
    "body one",
    "```md",
    "### Task 9: inside a fence",
    "```",
    "tail one",
    "",
    "### Task 2: Two",
    "body two",
    "",
  ].join("\n");

  it("returns a task with its fenced block and stops at the next heading", () => {
    const t = taskText(md, 1)!;
    expect(t).toContain("### Task 9: inside a fence");
    expect(t).toContain("tail one");
    expect(t).not.toContain("Task 2");
    expect(taskText(md, 2)).toBe("### Task 2: Two\nbody two");
    expect(taskText(md, 9)).toBeNull();
  });

  it("drops the agentic-workers line and the Slices section from the header", () => {
    const h = planHeader(md);
    expect(h).toContain("Goal: export.");
    expect(h).toContain("## Tasks");
    expect(h).not.toContain("agentic workers");
    expect(h).not.toContain("## Slices");
    expect(h).not.toContain("vost-slices");
  });
});

describe("fast plans", () => {
  it("accepts fast on one slice with one task", () => {
    const r = parsePlan(FAST_PLAN) as ParsedPlan;
    expect(r.slices[0]!.fast).toBe(true);
  });

  it("refuses fast on a slice with two tasks or on a plan with two slices", () => {
    const two = parsePlan(tasks(1, 2) + slicesBlock(`[{ "n": 1, "title": "S", "branch": "b", "tasks": [1, 2], "fast": true }]`));
    expect(messages(two)).toMatch(/fast is allowed only on a plan with one slice and one task/);
    const slices = parsePlan(tasks(1, 2) + slicesBlock(`[{ "n": 1, "title": "S", "branch": "b", "tasks": [1], "fast": true }, ${slice(2, [2])}]`));
    expect(messages(slices)).toMatch(/fast is allowed only on a plan with one slice and one task/);
  });
});
