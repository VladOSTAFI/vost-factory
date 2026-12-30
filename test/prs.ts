import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateJob } from "../src/job/store.js";
import { worktreePath } from "../src/worktrees.js";
import { makeProject } from "./factory.js";
import { fakeGh } from "./fakegh.js";
import { git } from "./helpers.js";

/** A pr_review job whose slices have real worktrees and an open PR each (the fake keeps the PRs). */
export async function openPrs(slices = 3) {
  const t = await makeProject(undefined, slices);
  const gh = fakeGh();
  let parent = git(t.repo, "rev-parse", "main");
  for (const [i, s] of t.job.slices.entries()) {
    const dir = worktreePath(t.project, s);
    git(t.repo, "worktree", "add", "-q", "-b", s.branch, dir, parent);
    writeFileSync(join(dir, `f${i + 1}.txt`), `${i + 1}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `slice ${i + 1}`);
    const head = git(dir, "rev-parse", "HEAD");
    const p = parent;
    gh.editPrs((prs) =>
      prs.push({ number: i + 1, url: `https://github.com/acme/widgets/pull/${i + 1}`, isDraft: true, baseRefName: i === 0 ? "main" : `feature/s${i}`, headRefName: s.branch, state: "OPEN", title: s.title, body: "" }),
    );
    await updateJob(t.project, t.job.id, (j) => ({
      ...j,
      state: "pr_review",
      slices: j.slices.map((x) => (x.n === i + 1 ? { ...x, parentCommit: p, headCommit: head, state: "passed" as const, pr: { number: i + 1, url: `https://github.com/acme/widgets/pull/${i + 1}`, createdByFactory: true } } : x)),
    }));
    parent = head;
  }
  const setState = (n: number, state: string) => gh.editPrs((prs) => void (prs.find((p) => p.number === n)!.state = state));
  return { ...t, gh, setState };
}
