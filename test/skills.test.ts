import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "skills");
const skills = readdirSync(dir).map((n) => ({ n, text: readFileSync(join(dir, n, "SKILL.md"), "utf8") }));

/** Text of every `!` injection: inline !`...` and fenced ```! blocks. */
function injections(text: string): string[] {
  return [...text.matchAll(/!`([^`]*)`/g)].map((m) => m[1]!).concat([...text.matchAll(/```!\n([\s\S]*?)```/g)].map((m) => m[1]!));
}
const userOnly = (t: string) => /^disable-model-invocation: true$/m.test(t);

describe("skills", () => {
  it("every skill with a ! injection is user-only or never puts $ARGUMENTS in the injected command", () => {
    for (const { n, text } of skills) {
      for (const inj of injections(text)) {
        expect(userOnly(text) || !inj.includes("$ARGUMENTS"), n).toBe(true);
      }
    }
  });

  it("injected commands never expand $ARGUMENTS in the shell: only inside a quoted heredoc", () => {
    for (const { n, text } of skills) {
      for (const inj of injections(text).filter((i) => i.includes("$ARGUMENTS"))) {
        expect(inj, n).toMatch(/<<'VOST_ARG'\n\$ARGUMENTS\nVOST_ARG\n?$/);
      }
    }
  });

  it("no skill pipes model-composed text through a heredoc: only the user's $ARGUMENTS goes through VOST_ARG", () => {
    for (const { n, text } of skills) {
      for (const m of text.matchAll(/<<-?\s*['"]?(\w+)['"]?/g)) {
        expect(m[1], n).toBe("VOST_ARG");
      }
    }
  });

  it("approve, revise, answer, feedback and cancel are user-only", () => {
    for (const n of ["approve", "revise", "answer", "feedback", "cancel"]) {
      expect(userOnly(skills.find((s) => s.n === n)!.text), n).toBe(true);
    }
  });

  it("no file under skills/ or agents/ contains \"superpowers:\"", () => {
    for (const root of ["skills", "agents"]) {
      for (const f of filesUnder(join(dir, "..", root))) {
        expect(readFileSync(f, "utf8"), f).not.toContain("superpowers:");
      }
    }
  });

  it("every \"vost:<name>\" reference points to an existing skill or agent", () => {
    const agentsDir = join(dir, "..", "agents");
    const known = new Set([
      ...skills.map((s) => s.n),
      ...(existsSync(agentsDir) ? readdirSync(agentsDir).map((n) => n.replace(/\.md$/, "")) : []),
    ]);
    for (const root of ["skills", "agents"]) {
      for (const f of filesUnder(join(dir, "..", root))) {
        for (const m of readFileSync(f, "utf8").matchAll(/(?<![\w/.-])vost:([a-z][a-z-]*)/g)) {
          expect(known.has(m[1]!), `${f}: vost:${m[1]}`).toBe(true);
        }
      }
    }
  });

  it("every relative link in a skill resolves", () => {
    for (const f of filesUnder(dir).filter((p) => p.endsWith(".md"))) {
      const text = readFileSync(f, "utf8").replace(/```[\s\S]*?```/g, "");
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1]!.split("#")[0]!;
        if (target === "" || /^[a-z]+:/i.test(target)) continue;
        expect(existsSync(resolve(dirname(f), target)), `${f}: ${m[1]}`).toBe(true);
      }
    }
  });

  it("run is model-driven, never calls vost approve, and names the loop commands", () => {
    const t = skills.find((s) => s.n === "run")!.text;
    expect(userOnly(t)).toBe(false);
    expect(t).not.toMatch(/bin\/vost" approve/);
    expect(/^allowed-tools:.*\bapprove\b/m.test(t)).toBe(false);
    for (const c of ["runner-start", "next --json --running", "runner-stop", "run_in_background"]) expect(t).toContain(c);
    expect(t).toContain("${CLAUDE_SESSION_ID}");
  });

  it("I5: every CLI verb vost next can hand out (args and after) is in the run skill's allowed-tools", () => {
    const t = skills.find((s) => s.n === "run")!.text;
    const allowed = /^allowed-tools: (.*)$/m.exec(t)![1]!;
    const src = readFileSync(join(dir, "..", "src", "next.ts"), "utf8");
    const verbs = new Set([...src.matchAll(/\b(?:args|after): \["([a-z-]+)"/g)].map((m) => m[1]!));
    expect(verbs.size).toBeGreaterThan(5);
    for (const v of ["start", "prepare", "gate", "slice-done", "restack", "fix-done", "feedback-done", "review-start", "review-done", "publish"]) expect(verbs.has(v), v).toBe(true);
    for (const v of verbs) expect(allowed, v).toContain(`Bash("\${CLAUDE_PLUGIN_ROOT}/bin/vost" ${v} *)`);
  });

  it("M5: skills run the CLI through the plugin's bin/vost, never a bare `vost <verb>` command", () => {
    for (const { n, text } of skills) {
      expect(text, n).not.toMatch(/(?<!not |never )run `vost [a-z]/i);
    }
  });

  it("M6: init may run only vost init and vost doctor", () => {
    const allowed = /^allowed-tools: (.*)$/m.exec(skills.find((s) => s.n === "init")!.text)![1]!;
    expect(allowed).toBe('Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" init *) Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" doctor *)');
  });

  it("M8: every ported skill's description limits it to vost jobs", () => {
    for (const n of ["brainstorming", "writing-plans", "test-driven-development", "systematic-debugging", "verification-before-completion", "receiving-code-review"]) {
      const d = /^description: (.*)$/m.exec(skills.find((s) => s.n === n)!.text)![1]!;
      expect(d, n).toMatch(/^"?Use inside a vost job/);
      expect(d, n).not.toMatch(/MUST/);
    }
  });

  it("the slice instructions live in the agent definitions: no skill folder for them, and writing-plans says the factory executes the plan", () => {
    expect(existsSync(join(dir, "subagent-driven-development"))).toBe(false);
    const wp = skills.find((s) => s.n === "writing-plans")!.text;
    expect(wp).not.toContain("subagent-driven-development");
    expect(wp).toMatch(/factory executes/i);
  });

  it("approve continues into run when the plan was approved", () => {
    expect(skills.find((s) => s.n === "approve")!.text).toContain("vost:run");
  });

  it("the ported skills and the new skill exist", () => {
    for (const n of [
      "new",
      "brainstorming",
      "writing-plans",
      "test-driven-development",
      "systematic-debugging",
      "verification-before-completion",
      "receiving-code-review",
    ]) {
      expect(existsSync(join(dir, n, "SKILL.md")), n).toBe(true);
    }
    expect(userOnly(skills.find((s) => s.n === "new")!.text)).toBe(true);
  });
});

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((n) => {
    const p = join(root, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}
