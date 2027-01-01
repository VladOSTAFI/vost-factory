import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "../paths.js";
import type { Job } from "./schema.js";
import { jobDir } from "./store.js";

type Event = { at: string; from: string | null; to: string };

/**
 * The heading (`## Answer <time>`) of the user's answer that belongs to the job's current fix cycle, or null.
 * A cycle starts when a final review starts (building -> reviewing) or feedback arrives (pr_review -> building, or done -> building for a job finished locally);
 * an answer given before that start was about something else and is never handed to a later agent.
 */
export async function currentAnswer(project: Project, job: Job): Promise<string | null> {
  const dir = jobDir(project, job.id);
  const blocked = await readFile(join(dir, "blocked.md"), "utf8").catch(() => "");
  const answers = [...blocked.matchAll(/^## Answer (\S+)$/gm)];
  const last = answers.at(-1);
  if (!last) return null;
  const events = (await readFile(join(dir, "events.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Event];
      } catch {
        return [];
      }
    });
  const start = events.filter((e) => (e.from === "building" && e.to === "reviewing") || e.from === "pr_review" || e.from === "done").at(-1);
  if (!start) return null;
  return last[1]! > start.at ? last[0] : null;
}
