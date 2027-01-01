import { z } from "zod";

export type SliceSpec = {
  n: number;
  title: string;
  branch: string;
  tasks: number[];
  surfaces: ("security" | "ui")[];
  fast?: boolean | undefined;
};
export type TaskRef = { n: number; title: string; slice: number; dependsOn: number[] };
export type PlanError = { message: string; line?: number };
export type ParsedPlan = { slices: SliceSpec[]; tasks: TaskRef[] };

const SliceSchema = z.strictObject({
  n: z.number().int().min(1),
  title: z.string().min(1),
  branch: z.string().min(1),
  tasks: z.array(z.number().int().min(1)).min(1, "a slice needs at least one task"),
  surfaces: z.array(z.enum(["security", "ui"])).default([]),
  fast: z.boolean().optional(),
});

type Heading = { n: number; title: string; line: number; dependsOn: number[] };

/** Lines outside fenced code blocks, with the contents of `vost-slices` blocks collected. */
function scan(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  const tasks: Heading[] = [];
  const blocks: { line: number; text: string }[] = [];
  let fence: { marker: string; info: string; start: number; body: string[] } | null = null;
  let current: Heading | null = null;
  lines.forEach((text, i) => {
    const f = /^(\s{0,3})(`{3,}|~{3,})\s*(.*)$/.exec(text);
    if (fence) {
      if (f && f[2]!.startsWith(fence.marker) && f[3]!.trim() === "") {
        if (fence.info === "vost-slices") blocks.push({ line: fence.start, text: fence.body.join("\n") });
        fence = null;
      } else fence.body.push(text);
      return;
    }
    if (f) {
      fence = { marker: f[2]!, info: f[3]!.trim().split(/\s+/)[0] ?? "", start: i + 1, body: [] };
      return;
    }
    const h = /^###\s+Task\s+(\d+)\s*[:.-]?\s*(.*)$/i.exec(text);
    if (h) {
      current = { n: Number(h[1]), title: h[2]!.trim(), line: i + 1, dependsOn: [] };
      tasks.push(current);
      return;
    }
    if (/^#{1,3}\s/.test(text)) current = null;
    const d = /^\s*[-*]?\s*\**Depends on:?\**:?\s*(.*)$/i.exec(text);
    if (d && current) {
      const refs = d[1]!.match(/\d+/g) ?? [];
      current.dependsOn.push(...refs.map(Number));
    }
  });
  return { tasks, blocks, unclosed: fence };
}

/**
 * Reads the task headings (`### Task N: title`), `Depends on: Task N` lines and the `vost-slices`
 * block of a plan, and checks them against each other. Returns every problem found, not just the first.
 */
export function parsePlan(markdown: string): ParsedPlan | PlanError[] {
  const errors: PlanError[] = [];
  const { tasks, blocks, unclosed } = scan(markdown);
  const err = (message: string, line?: number) => errors.push(line === undefined ? { message } : { message, line });

  if (unclosed) err("a fenced code block is never closed", (unclosed as { start: number }).start);
  if (blocks.length === 0) return [{ message: "plan.md has no ```vost-slices block (add the Slices section)" }];
  if (blocks.length > 1) return [{ message: "plan.md has more than one vost-slices block", line: blocks[1]!.line }];
  const block = blocks[0]!;

  let raw: unknown;
  try {
    raw = JSON.parse(block.text);
  } catch (e) {
    return [{ message: `the vost-slices block is not valid JSON: ${(e as Error).message}`, line: block.line }];
  }
  const parsed = z.array(SliceSchema).min(1, "the vost-slices block lists no slices").safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => ({
      message: `vost-slices ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`,
      line: block.line,
    }));
  }
  const slices = parsed.data;

  slices.forEach((s, i) => {
    if (s.n !== i + 1) err(`slice numbers must be 1..${slices.length} in order; position ${i + 1} has n=${s.n}`, block.line);
  });
  if (slices.some((s) => s.fast) && (slices.length !== 1 || slices[0]!.tasks.length !== 1)) {
    err("fast is allowed only on a plan with one slice and one task", block.line);
  }
  const branches = new Map<string, number>();
  for (const s of slices) {
    if (branches.has(s.branch)) err(`slices ${branches.get(s.branch)} and ${s.n} use the same branch ${s.branch}`, block.line);
    branches.set(s.branch, s.n);
  }

  const headings = new Map<number, Heading>();
  for (const t of tasks) {
    if (headings.has(t.n)) err(`task ${t.n} is defined twice`, t.line);
    else headings.set(t.n, t);
  }
  const sliceOf = new Map<number, number>();
  for (const s of slices) {
    for (const n of s.tasks) {
      if (!headings.has(n)) err(`slice ${s.n} lists task ${n}, which has no "### Task ${n}:" heading`, block.line);
      const prev = sliceOf.get(n);
      if (prev !== undefined) err(`task ${n} belongs to two slices (${prev} and ${s.n})`, block.line);
      else sliceOf.set(n, s.n);
    }
  }
  for (const t of headings.values()) {
    if (!sliceOf.has(t.n)) err(`task ${t.n} belongs to no slice`, t.line);
  }
  for (const t of headings.values()) {
    const own = sliceOf.get(t.n);
    if (own === undefined) continue;
    for (const dep of t.dependsOn) {
      if (!headings.has(dep)) {
        err(`task ${t.n} depends on task ${dep}, which does not exist`, t.line);
        continue;
      }
      const ds = sliceOf.get(dep);
      if (ds !== undefined && ds > own) {
        err(`task ${t.n} (slice ${own}) depends on task ${dep} in a later slice (${ds})`, t.line);
      }
    }
  }
  if (errors.length > 0) return errors;

  return {
    slices,
    tasks: [...headings.values()].map((t) => ({ n: t.n, title: t.title, slice: sliceOf.get(t.n)!, dependsOn: t.dependsOn })),
  };
}

export const planErrorText = (errors: PlanError[]) =>
  errors.map((e) => `  ${e.line !== undefined ? `line ${e.line}: ` : ""}${e.message}`).join("\n");

const FENCE = /^(\s{0,3})(`{3,}|~{3,})\s*(.*)$/;

/** Calls `visit(line, index, inFence)` for every line; a fence line itself counts as inside the fence. Same fence rule as `scan`. */
function walk(markdown: string, visit: (text: string, i: number, inFence: boolean) => boolean | void): void {
  let fence: string | null = null;
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    const f = FENCE.exec(text);
    let inFence = fence !== null;
    if (fence !== null) {
      if (f && f[2]!.startsWith(fence) && f[3]!.trim() === "") fence = null;
    } else if (f) {
      fence = f[2]!;
      inFence = true;
    }
    if (visit(text, i, inFence) === false) return;
  }
}

/** The text of `### Task n`: from its heading to the next level 1-3 heading outside a fenced block. Null when there is no such heading. */
export function taskText(markdown: string, n: number): string | null {
  const lines = markdown.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  walk(markdown, (text, i, inFence) => {
    if (inFence) return;
    if (start < 0) {
      const h = /^###\s+Task\s+(\d+)\b/i.exec(text);
      if (h && Number(h[1]) === n) start = i;
    } else if (/^#{1,3}\s/.test(text)) {
      end = i;
      return false;
    }
  });
  return start < 0 ? null : lines.slice(start, end).join("\n").trimEnd();
}

/** The plan's text before the first task heading, without the "For agentic workers" line and a `## Slices` section. */
export function planHeader(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const keep: string[] = [];
  let skipping = false;
  walk(markdown, (text, i, inFence) => {
    if (!inFence) {
      if (/^###\s+Task\s+\d+/i.test(text)) return false;
      if (/^#{1,3}\s/.test(text)) skipping = /^##\s+Slices\s*$/i.test(text);
      if (/^>\s*\*\*For agentic workers:\*\*/i.test(text)) return;
    }
    if (!skipping) keep.push(lines[i]!);
  });
  return keep.join("\n").trim();
}
