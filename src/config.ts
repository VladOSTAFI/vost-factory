import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { blocked, refused, usageError } from "./errors.js";
import type { Project } from "./paths.js";

/** A path inside the repository: relative, with no `..` segment, so a check can never leave the worktree. */
const insideRepo = (p: string) => !isAbsolute(p) && !p.startsWith("~") && !p.split(/[\\/]/).includes("..");

const CheckSchema = z.strictObject({
  name: z.string().min(1),
  run: z.string().min(1),
  timeoutSec: z.number().int().positive().default(900),
  /** Directory the command starts in, relative to the repository root; default the root. */
  cwd: z.string().min(1).refine(insideRepo, "must be a relative path inside the repository (no .., not absolute)").optional(),
  /**
   * Globs (relative to the repository root). When set, the gate runs the check only if the slice changed a
   * matching file, and reports it as skipped otherwise. The baseline always runs every check.
   */
  paths: z.array(z.string().min(1).refine(insideRepo, "must be a relative glob inside the repository")).min(1, "must not be empty; leave paths out to always run the check").optional(),
});

export const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable", "default"] as const;
export const ROLES = ["sliceLead", "implementer", "taskReviewer", "fixer", "reviewerCode", "reviewerSecurity", "reviewerUi"] as const;
export type Role = (typeof ROLES)[number];

const modelMessage = `must be one of: ${MODEL_ALIASES.join(", ")}`;
const ModelAlias = z.enum(MODEL_ALIASES, { error: modelMessage });
const ModelsSchema = z.union([
  ModelAlias,
  z.strictObject({
    sliceLead: ModelAlias.optional(),
    implementer: ModelAlias.optional(),
    taskReviewer: ModelAlias.optional(),
    fixer: ModelAlias.optional(),
    reviewerCode: ModelAlias.optional(),
    reviewerSecurity: ModelAlias.optional(),
    reviewerUi: ModelAlias.optional(),
  }),
], { error: `must be a model or an object of models per role; allowed models: ${MODEL_ALIASES.join(", ")}` });

const RuleSchema = z
  .strictObject({
    name: z.string().min(1),
    paths: z.array(z.string().min(1)).min(1).optional(),
    pattern: z.string().optional(),
  })
  .superRefine((r, ctx) => {
    if (r.paths === undefined && r.pattern === undefined) {
      ctx.addIssue({ code: "custom", message: "needs paths or pattern" });
    }
    if (r.pattern !== undefined) {
      try {
        new RegExp(r.pattern);
      } catch (e) {
        ctx.addIssue({ code: "custom", path: ["pattern"], message: `pattern must compile: ${(e as Error).message}` });
      }
    }
  });

export const ConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    base: z.string().min(1).default("main"),
    remote: z.string().min(1).default("origin"),
    concurrency: z.number().int().min(1).default(2),
    maxRounds: z.number().int().min(1).default(3),
    maxCostUsdPerJob: z.number().positive().nullable().default(null),
    setup: z.array(z.string().min(1)).default([]),
    checks: z.array(CheckSchema).min(1, "must contain at least one check"),
    protectedPaths: z.array(z.string().min(1)).default([".github/workflows/**"]),
    reviewers: z
      .strictObject({
        code: z.string().default("opus"),
        security: z.string().default("opus"),
        ui: z.string().default("sonnet"),
      })
      .default({ code: "opus", security: "opus", ui: "sonnet" }),
    publish: z.enum(["github", "local"]).default("github"),
    taskReview: z.enum(["always", "never"]).default("always"),
    models: ModelsSchema.optional(),
    reviewRules: z.strictObject({ security: z.array(RuleSchema).optional(), ui: z.array(RuleSchema).optional() }).default({}),
    fastPath: z.boolean().default(false),
    fastPathMaxLines: z.number().int().positive().default(300),
    incrementalReview: z.boolean().default(false),
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.checks.forEach((ch, i) => {
      if (seen.has(ch.name)) {
        ctx.addIssue({ code: "custom", path: ["checks", i, "name"], message: `duplicate check name "${ch.name}"` });
      }
      seen.add(ch.name);
    });
  });

export type Config = z.output<typeof ConfigSchema>;
export type Check = Config["checks"][number];

/** Validates a config object; the error message names every invalid field. */
export function parseConfig(raw: unknown, source = "config"): Config {
  const r = ConfigSchema.safeParse(raw);
  if (r.success) return r.data;
  const lines = r.error.issues.map((i) => `  ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
  throw usageError(`invalid ${source}:\n${lines.join("\n")}`);
}

export async function loadConfig(project: Project): Promise<{ config: Config; sha256: string; gateSha256: string }> {
  const file = join(project.vostDir, "config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw blocked(`${file} not found; run /vost:init first`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw refused(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const config = parseConfig(raw, file);
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  // the gate hash covers only what decides a gate result, so editing another setting never invalidates a PASS
  const gateSha256 = sha(JSON.stringify({ setup: config.setup, checks: config.checks, protectedPaths: config.protectedPaths }));
  return { config, sha256: sha(text), gateSha256 };
}
