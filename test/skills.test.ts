import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

  it("approve, revise, answer and cancel are user-only", () => {
    for (const n of ["approve", "revise", "answer", "cancel"]) {
      expect(userOnly(skills.find((s) => s.n === n)!.text), n).toBe(true);
    }
  });
});
