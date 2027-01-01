import { ROLES, type Config, type Role } from "./config.js";
import type { Job } from "./job/schema.js";

export type Settings = {
  taskReview: "always" | "never";
  fastPathMaxLines: number;
  incrementalReview: boolean;
  models: Record<Role, string>;
};

/** What each role runs on today (the `model:` line of its agent definition). */
const FRONTMATTER: Record<"sliceLead" | "implementer" | "fixer" | "taskReviewer", string> = {
  sliceLead: "sonnet",
  implementer: "sonnet",
  fixer: "sonnet",
  taskReviewer: "opus",
};
const REVIEWER_FIELD = { reviewerCode: "code", reviewerSecurity: "security", reviewerUi: "ui" } as const;

/** Per role: models.<role>, then the string form of models, then reviewers.<x> (reviewer roles), then the definition's model. */
export function resolveModels(config: Config): Record<Role, string> {
  const m = config.models;
  const out = {} as Record<Role, string>;
  for (const role of ROLES) {
    const own = typeof m === "object" ? m[role] : undefined;
    const all = typeof m === "string" ? m : undefined;
    const fallback = role in REVIEWER_FIELD ? config.reviewers[REVIEWER_FIELD[role as keyof typeof REVIEWER_FIELD]] : FRONTMATTER[role as keyof typeof FRONTMATTER];
    out[role] = own ?? all ?? fallback;
  }
  return out;
}

export function resolveSettings(config: Config): Settings {
  return {
    taskReview: config.taskReview,
    fastPathMaxLines: config.fastPathMaxLines,
    incrementalReview: config.incrementalReview,
    models: resolveModels(config),
  };
}

/** The job's frozen settings, or the current config's for a job started before 1.3.0. A fast job never runs task review. */
export function jobSettings(job: Job, config: Config): Settings {
  const s = job.settings ?? resolveSettings(config);
  return job.fast ? { ...s, taskReview: "never" } : s;
}

/** The value to pass as `model` when dispatching; `default` leaves it out so the agent definition decides. */
export const dispatchModel = (m: string): string | undefined => (m === "default" ? undefined : m);
