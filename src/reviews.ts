import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { blockJob } from "./job/blocking.js";
import type { Job } from "./job/schema.js";
import { jobDir } from "./job/store.js";
import type { Project } from "./paths.js";

export const SEVERITIES = ["critical", "important", "minor"] as const;

const FindingSchema = z.strictObject({
  slice: z.number().int().min(1),
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().min(1).optional(),
  text: z.string().min(1),
});
export type Finding = z.output<typeof FindingSchema>;

const ReviewSchema = z.strictObject({ verdict: z.enum(["pass", "changes"]), findings: z.array(FindingSchema) });
export type Review = z.output<typeof ReviewSchema>;

export type ReviewerName = "reviewer-code" | "reviewer-security" | "reviewer-ui";

/** The number of the review round the job is in: round 1 is the first review. `job.round` counts the fix rounds so far. */
export const reviewRound = (job: Job) => job.round + 1;

/** After feedback the round counter restarts, so each feedback cycle keeps its reviews in its own folder. */
export const reviewsDir = (project: Project, job: Job, round: number) =>
  join(jobDir(project, job.id), "reviews", ...(job.feedbackCycle > 0 ? [`feedback-${job.feedbackCycle}`] : []), `round-${round}`);

/** Slices still open: not merged on GitHub. */
export const openSlices = (job: Job) => [...job.slices].filter((s) => s.state !== "merged").sort((a, b) => a.n - b.n);

/** The reviewers recorded by `review-start`; for a job from 1.2.0 already in review: the code reviewer, plus security and ui when any slice marks that surface. */
export function selectReviewers(job: Job): ReviewerName[] {
  if (job.reviewers !== null) return job.reviewers.map((r) => r.name);
  const surfaces = new Set(job.slices.flatMap((s) => s.surfaces));
  const names: ReviewerName[] = ["reviewer-code"];
  if (surfaces.has("security")) names.push("reviewer-security");
  if (surfaces.has("ui")) names.push("reviewer-ui");
  return names;
}

/** Reviewers of the current round that already left a result file. */
export async function reviewsDone(project: Project, job: Job): Promise<string[]> {
  const dir = reviewsDir(project, job, reviewRound(job));
  return selectReviewers(job).filter((name) => existsSync(join(dir, `${name}.json`)));
}

export type ReviewOutcome =
  | { status: "waiting"; missing: string[] }
  | { status: "ask-again"; reviewer: string; problem: string }
  | { status: "blocked"; reviewer: string; problem: string }
  | { status: "pass"; minor: Finding[] }
  | { status: "changes"; blocking: Finding[]; minor: Finding[] };

/** What is wrong with a result file, or null with the parsed review. */
export async function readReview(file: string, job: Job): Promise<{ review: Review } | { problem: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return { problem: `${file} is not valid JSON` };
  }
  const r = ReviewSchema.safeParse(raw);
  if (!r.success) return { problem: `${file} has the wrong shape: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}` };
  const missing = r.data.findings.filter((f) => !job.slices.some((s) => s.n === f.slice));
  if (missing.length > 0) {
    return { problem: `findings name slice(s) ${[...new Set(missing.map((f) => f.slice))].join(", ")}, but this job has slices 1 to ${job.slices.length}` };
  }
  // a finding on a merged slice (its code is in the base now) belongs to the lowest open slice
  const lowest = openSlices(job)[0]?.n;
  const move = (n: number) => (job.slices.find((s) => s.n === n)?.state === "merged" && lowest !== undefined ? lowest : n);
  return { review: { ...r.data, findings: r.data.findings.map((f) => ({ ...f, slice: move(f.slice) })) } };
}

/**
 * Reads the result files of the current round. A file that is invalid (not JSON, wrong shape, or a finding
 * for a slice that does not exist) is deleted and the reviewer is asked again once, with the reason in
 * `<name>.feedback.md`; a second invalid file blocks the job. Only `critical` and `important` findings
 * require changes, whatever the verdict says; `minor` findings are returned for the ledger.
 */
export async function collectReviews(project: Project, job: Job): Promise<ReviewOutcome> {
  const dir = reviewsDir(project, job, reviewRound(job));
  await mkdir(dir, { recursive: true });
  const names = selectReviewers(job);
  const missing = names.filter((n) => !existsSync(join(dir, `${n}.json`)));
  if (missing.length > 0) return { status: "waiting", missing };

  const carried = new Set((job.reviewers ?? []).filter((r) => r.carried).map((r) => r.name));
  const reviews: Review[] = [];
  const fresh = new Set<Review>();
  for (const name of names) {
    const result = await readReview(join(dir, `${name}.json`), job);
    if ("problem" in result) {
      const retry = join(dir, `${name}.retry`);
      await rm(join(dir, `${name}.json`), { force: true });
      if (existsSync(retry)) {
        await blockJob(
          project,
          job,
          `${name} returned an invalid result twice in round ${reviewRound(job)}: ${result.problem}.`,
          "Look at the reviewer's files in the reviews folder of the job, then answer with /vost:answer to run the review again.",
        );
        await rm(retry, { force: true });
        return { status: "blocked", reviewer: name, problem: result.problem };
      }
      await writeFile(retry, "1\n");
      await writeFile(join(dir, `${name}.feedback.md`), `# Your result was refused\n\n${result.problem}.\n\nWrite ${name}.json again in the agreed shape; every finding names a slice of this job.\n`);
      return { status: "ask-again", reviewer: name, problem: result.problem };
    }
    reviews.push(result.review);
    if (!carried.has(name)) fresh.add(result.review);
  }
  const all = reviews.flatMap((r) => r.findings);
  const blocking = all.filter((f) => f.severity !== "minor");
  // a carried result was logged in the round it came from
  const minor = reviews.filter((r) => fresh.has(r)).flatMap((r) => r.findings).filter((f) => f.severity === "minor");
  return blocking.length > 0 ? { status: "changes", blocking, minor } : { status: "pass", minor };
}

export const describeFinding = (f: Finding) => `- slice ${f.slice}, ${f.severity}: ${f.file}${f.line !== undefined ? `:${f.line}` : ""}: ${f.text}`;

/** Appends the minor findings of a round to ledger.md (they also go into the PR body later). */
export async function ledgerMinor(project: Project, job: Job, minor: Finding[]): Promise<void> {
  if (minor.length === 0) return;
  await appendFile(join(jobDir(project, job.id), "ledger.md"), `\n## Review round ${reviewRound(job)}: minor findings, not fixed\n\n${minor.map(describeFinding).join("\n")}\n`);
}

/** One brief per slice with blocking findings: reviews/round-<k>/fix-<slice>.md. */
export async function writeFixBriefs(project: Project, job: Job, round: number, blocking: Finding[]): Promise<number[]> {
  const dir = reviewsDir(project, job, round);
  const slices = [...new Set(blocking.map((f) => f.slice))].sort((a, b) => a - b);
  for (const n of slices) {
    const mine = blocking.filter((f) => f.slice === n);
    await writeFile(join(dir, `fix-${n}.md`), `# Findings to fix in slice ${n}\n\n${mine.map(describeFinding).join("\n")}\n`);
  }
  return slices;
}
