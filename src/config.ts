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

export async function loadConfig(project: Project): Promise<{ config: Config; sha256: string }> {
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
  return { config, sha256: createHash("sha256").update(text).digest("hex") };
}
