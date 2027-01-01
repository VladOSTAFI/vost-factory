import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "agents");
const agents = readdirSync(dir).map((f) => {
  const text = readFileSync(join(dir, f), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const front = Object.fromEntries((m?.[1] ?? "").split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
  return { file: f, text, front, tools: (front.tools ?? "").split(/\s*,\s*/) };
});
const get = (name: string) => agents.find((a) => a.front.name === name)!;

// Plugin agents ignore hooks, mcpServers and permissionMode, so they must not be used (SPIKES S3).
const SUPPORTED = ["name", "description", "tools", "model", "color"];

describe("agents", () => {
  it("the build agents and the three final reviewers exist", () => {
    expect(agents.map((a) => a.front.name).sort()).toEqual(["implementer", "reviewer-code", "reviewer-security", "reviewer-ui", "slice-lead", "task-reviewer"]);
  });

  it("final reviewers cannot edit or nest, and may write only their two files", () => {
    for (const name of ["reviewer-code", "reviewer-security", "reviewer-ui"]) {
      expect(get(name).tools, name).not.toContain("Agent");
      expect(get(name).tools, name).not.toContain("Edit");
      expect(get(name).text, name).toMatch(/Write tool is for two files only/);
      expect(get(name).text, name).toContain('"verdict"');
    }
  });

  it("agent files use only supported frontmatter keys", () => {
    for (const a of agents) {
      expect(Object.keys(a.front).filter((k) => !SUPPORTED.includes(k)), a.file).toEqual([]);
      expect(a.front.name, a.file).toBeTruthy();
      expect(a.front.description, a.file).toBeTruthy();
    }
  });

  it("tools: the implementer has no Agent tool, the reviewer no Edit, the lead can nest", () => {
    expect(get("implementer").tools).not.toContain("Agent");
    expect(get("task-reviewer").tools).not.toContain("Agent");
    expect(get("task-reviewer").tools).not.toContain("Edit");
    expect(get("task-reviewer").text).toMatch(/Write tool is for one file only: your report/);
    expect(get("slice-lead").tools).toContain("Agent");
  });

  it("every prompt starts from the four fixed lines", () => {
    for (const a of agents) for (const word of ["Job folder", "Worktree", "Branch", "Slice"]) expect(a.text, a.file).toContain(`\`${word}\``);
  });

  it("slice-lead writes result.json in the agreed shape", () => {
    const t = get("slice-lead").text;
    expect(t).toContain('"status": "ready"');
    expect(t).toContain("result.json");
    expect(t).toContain('"blocked"');
  });

  it("prompts never include the job ID in commit instructions", () => {
    for (const a of agents) {
      expect(a.text, a.file).not.toMatch(/\b\d{3,}-[a-z0-9]+(-[a-z0-9]+)*\b/);
      // a line about commits may name the job ID only to forbid it
      for (const line of a.text.split("\n").filter((l) => /commit/i.test(l) && /job ID|job folder name/i.test(l))) {
        expect(line, `${a.file}: ${line}`).toMatch(/\bnever\b/i);
      }
    }
    expect(get("implementer").text).toMatch(/Never put the job ID .* in a commit message/);
  });

  it("no agent definition reads plugin files or names a vost skill", () => {
    for (const a of agents) {
      expect(a.text, a.file).not.toContain("CLAUDE_PLUGIN_ROOT");
      expect(a.text, a.file).not.toContain("skills/");
      expect(a.text, a.file).not.toMatch(/vost:(?!implementer|task-reviewer|slice-lead|reviewer-)/);
    }
    for (const name of ["slice-lead", "implementer", "task-reviewer"]) expect(get(name).text, name).not.toContain("plan.md");
    expect(existsSync(join(import.meta.dirname, "..", "skills", "subagent-driven-development"))).toBe(false);
  });

  it("build agents write results and reports only to the absolute paths they were given", () => {
    for (const name of ["slice-lead", "implementer", "task-reviewer", "reviewer-code", "reviewer-security", "reviewer-ui"]) {
      expect(get(name).text, name).toMatch(/only to the absolute paths? .*never in the worktree/);
    }
  });

  it("slice-lead: dispatches with stage lines and the brief's model, builds the package with git, caps fix rounds and resumes from the ledger", () => {
    const t = get("slice-lead").text;
    for (const s of ["Stage: implementation", "Stage: task-review", "Attempt:", "vost:implementer", "vost:task-reviewer", "task-<k>-package.diff", "git -C <worktree> log --oneline", "diff --stat", "diff -U10", "Maximum fix rounds per task review", "Ruling: <what> — <why> — <cost if wrong>", "Task review: never", "default"]) {
      expect(t, s).toContain(s);
    }
    expect(t).toMatch(/resum/i);
    expect(t).toMatch(/Read your brief at/);
  });

  it("security and ui reviewers no longer say they run only when a slice marks a surface", () => {
    for (const name of ["reviewer-security", "reviewer-ui"]) expect(get(name).text, name).not.toMatch(/when a slice marks/);
  });

  it("the implementer carries TDD inline and the task reviewer writes only its review file", () => {
    expect(get("implementer").text).toMatch(/fail/i);
    expect(get("implementer").text).not.toMatch(/test-driven-development/);
    expect(get("task-reviewer").text).toContain("task-<k>-review.md");
    expect(get("task-reviewer").text).toMatch(/ADDRESSED/);
  });
});
