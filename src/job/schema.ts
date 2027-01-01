import { z } from "zod";
import { ROLES } from "../config.js";

export const STATES = [
  "design",
  "design_review",
  "plan",
  "plan_review",
  "queued",
  "building",
  "reviewing",
  "publishing",
  "pr_review",
  "done",
  "blocked",
  "cancelled",
] as const;
export type State = (typeof STATES)[number];

const Sha = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase SHA-256 hex digest");

export const SourceSchema = z.strictObject({
  type: z.enum(["file", "text", "linear"]),
  ref: z.string(),
  ticket: z.string().min(1).optional(),
  sha256: Sha,
});
export type Source = z.output<typeof SourceSchema>;

export const ApprovalSchema = z.strictObject({ sha256: Sha, at: z.string() });
export type Approval = z.output<typeof ApprovalSchema>;

export const SliceSchema = z.strictObject({
  n: z.number().int().min(1),
  title: z.string(),
  branch: z.string().min(1),
  worktree: z.string(),
  surfaces: z.array(z.enum(["security", "ui"])).default([]),
  parentCommit: z.string().nullable().default(null),
  headCommit: z.string().nullable().default(null),
  state: z.enum(["pending", "building", "gating", "passed", "merged", "stale"]).default("pending"),
  /** Consecutive gate FAILs of the current build cycle; reset by a pass, a fix and a restack. */
  attempt: z.number().int().min(0).default(0),
  /** Number of the newest gate-<k>.log (monotonic, independent of `attempt`). */
  gateLog: z.number().int().min(0).nullable().default(null),
  /** Rounds granted beyond maxRounds: one each time a maxRounds block is answered. */
  extraRounds: z.number().int().min(0).default(0),
  gate: z
    .strictObject({
      verdict: z.enum(["pass", "fail"]),
      commit: z.string(),
      parent: z.string(),
      configSha256: z.string(),
    })
    .nullable()
    .default(null),
  pr: z.strictObject({ number: z.number().int(), url: z.string(), createdByFactory: z.boolean().optional() }).nullable().default(null),
});
export type Slice = z.output<typeof SliceSchema>;

export const SettingsSchema = z.strictObject({
  taskReview: z.enum(["always", "never"]),
  fastPathMaxLines: z.number().int().positive(),
  incrementalReview: z.boolean(),
  models: z.strictObject(Object.fromEntries(ROLES.map((r) => [r, z.string()])) as Record<(typeof ROLES)[number], z.ZodString>),
});

export const RunSchema = z.strictObject({
  stage: z.string(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  attempt: z.number().int(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  tokens: z.strictObject({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
  costUsd: z.number().nullable(),
});
export type Run = z.output<typeof RunSchema>;

/** What a rerun reviewer gets in an incremental round: its previous result and the slices the fix changed. */
const IncrementalSchema = z.strictObject({
  previousResult: z.string(),
  changes: z.array(z.strictObject({ slice: z.number().int(), from: z.string(), to: z.string() })),
});

export const JobSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^\d{3,}-[a-z0-9]+(-[a-z0-9]+)*$/),
  title: z.string().min(1),
  source: SourceSchema,
  base: z.string().min(1),
  state: z.enum(STATES),
  resumeState: z.enum(STATES).nullable().default(null),
  approvals: z
    .strictObject({ design: ApprovalSchema.nullable().default(null), plan: ApprovalSchema.nullable().default(null) })
    .default({ design: null, plan: null }),
  /** Protected files approved by the user, each bound to the exact content hash. */
  allowedProtected: z.array(z.strictObject({ path: z.string().min(1), blobSha: z.string().min(1) })).default([]),
  round: z.number().int().min(0).default(0),
  /** Final review rounds granted beyond maxRounds: one each time a maxRounds block of the final review is answered. */
  extraReviewRounds: z.number().int().min(0).default(0),
  /** Slices (ascending) that still have to fix the findings of the last final review. */
  pendingFixes: z.array(z.number().int().min(1)).default([]),
  /** Number of feedback rounds the user sent after the PRs were opened (reviews and fix briefs of each live in their own folder). */
  feedbackCycle: z.number().int().min(0).default(0),
  /** True from `vost feedback` until the reviewer has turned the feedback into findings (`vost feedback-done`). */
  pendingFeedback: z.boolean().default(false),
  slices: z.array(SliceSchema).default([]),
  costUsd: z.number().nullable().default(null),
  /** Budget granted beyond maxCostUsdPerJob: one more limit each time a cost block is answered. */
  costExtraUsd: z.number().min(0).default(0),
  /** True while the job is blocked because it passed the cost limit. */
  costBlocked: z.boolean().default(false),
  /** True while the job is blocked because design.md or plan.md changed after approval (/vost:approve re-approves). */
  approvalBlocked: z.boolean().default(false),
  /** Settings frozen at `vost start`; null for jobs started before 1.3.0 (they follow the config). */
  settings: SettingsSchema.nullable().default(null),
  /** True once a job was finished with publish "local" (branches kept, no PRs). */
  publishedLocally: z.boolean().default(false),
  runs: z.array(RunSchema).default([]),
  /** Reviewers of the current final review round with the reasons they were chosen. */
  reviewers: z
    .array(z.strictObject({ name: z.enum(["reviewer-code", "reviewer-security", "reviewer-ui"]), reasons: z.array(z.string()), carried: z.boolean().default(false), incremental: IncrementalSchema.nullable().default(null) }))
    .nullable()
    .default(null),
  fast: z.boolean().default(false),
  fastPathExit: z.strictObject({ reason: z.string(), at: z.string() }).nullable().default(null),
  reviewedHeads: z.record(z.string(), z.string()).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Job = z.output<typeof JobSchema>;

export const JOB_ID = /^\d{3,}-[a-z0-9]+(-[a-z0-9]+)*$/;
