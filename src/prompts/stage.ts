import type { Job, Slice } from "../job/schema.js";
import { jobDir } from "../job/store.js";
import type { Project } from "../paths.js";
import { worktreePath } from "../worktrees.js";

/** The stage a run's cost is recorded under; `gate`, `design`, `plan` and `orchestration` have no CLI-written prompt. */
export type Stage = "slice-lead" | "implementation" | "task-review" | "final-review" | "fixes" | "feedback" | "gate" | "design" | "plan" | "orchestration" | "unknown";

/** The two lines that follow the four fixed lines of every agent prompt. */
export const stageLines = (stage: Stage, attempt: number) => [`Stage: ${stage}`, `Attempt: ${attempt}`];

/** The head of every CLI-written agent prompt: the four fixed lines, the stage lines, then a blank line. */
export const promptHeader = (project: Project, job: Job, slice: Slice, title: string, stage: Stage, attempt: number) => [
  `Job folder: ${jobDir(project, job.id)}`,
  `Worktree: ${worktreePath(project, slice)}`,
  `Branch: ${slice.branch}`,
  `Slice: ${title}`,
  ...stageLines(stage, attempt),
  "",
];
