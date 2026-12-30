#!/usr/bin/env node
// End-to-end check of the whole publishing path against a real GitHub sandbox repository.
// Manual only: it uses the network and a GitHub token, so it is excluded from `npm test` and from CI.
// Read test/e2e/README.md first. Nothing here merges a PR or marks one ready.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixture");
const vostBin = resolve(here, "..", "..", "dist", "vost.mjs");

const repo = process.env.VOST_E2E_REPO;
if (!repo || process.env.VOST_E2E_CONFIRM !== "yes") {
  console.error("Set VOST_E2E_REPO to a local clone of the sandbox repository and VOST_E2E_CONFIRM=yes.\nIt creates branches and draft PRs there. See test/e2e/README.md.");
  process.exit(2);
}
const base = process.env.VOST_E2E_BASE ?? "main";
const keep = process.env.VOST_E2E_KEEP === "1";
const run = Date.now().toString(36);

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: "utf8", ...opts });
  if (opts.must !== false && r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}):\n${r.stdout}${r.stderr}`);
  return r;
};
const out = (cmd, args, opts) => sh(cmd, args, opts).stdout.trim();
const vost = (args, input, must = true) => sh("node", [vostBin, ...args], { input, must });
const vostJson = (args, input) => JSON.parse(vost([...args, "--json"], input).stdout);

// 1. Preconditions and the state of the main checkout that must not change.
if (!existsSync(vostBin)) throw new Error("dist/vost.mjs is missing; run npm run build first");
sh("gh", ["stack", "--help"]);
if (out("git", ["rev-parse", "--abbrev-ref", "HEAD"]) !== base) throw new Error(`the sandbox clone must have ${base} checked out`);
if (out("git", ["status", "--porcelain"]) !== "") throw new Error("the sandbox clone has uncommitted changes");
sh("git", ["fetch", "origin"]);
if (out("git", ["rev-parse", "HEAD"]) !== out("git", ["rev-parse", `origin/${base}`])) throw new Error(`${base} differs from origin/${base}`);
if (!existsSync(join(repo, "package.json")) || !existsSync(join(repo, "src", "index.mjs"))) {
  throw new Error("the sandbox repository is not seeded: copy test/e2e/fixture/seed into it (see the README)");
}
const mainHead = out("git", ["rev-parse", "HEAD"]);
const repoSlug = out("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);

const prs = [];
const worktrees = [];
try {
  // 2. A job with prepared approvals: config, request, design, plan, approve twice.
  if (!existsSync(join(repo, ".vost", "config.json"))) vost(["init", "--from-file", join(fixture, "config.json")]);
  const created = vostJson(["new", "--type", "text", "--ref", "inline", "--title", `CSV export ${run}`, "--base", base], readFileSync(join(fixture, "request.md"), "utf8"));
  const id = created.id;
  const jobDir = created.dir;
  copyFileSync(join(fixture, "design.md"), join(jobDir, "design.md"));
  vost(["submit", id]);
  vost(["approve", id]);
  writeFileSync(join(jobDir, "plan.md"), readFileSync(join(fixture, "plan.md"), "utf8").replaceAll("{{RUN}}", run));
  vost(["submit", id]);
  vost(["approve", id]);
  vost(["start", id]);

  // 3. Build the two slices by hand where the agents would: files, commit, reports, result, gate.
  const tasks = { 1: [1], 2: [2] };
  for (const n of [1, 2]) {
    const prepared = vostJson(["prepare", id, String(n)]);
    worktrees.push(prepared.worktree);
    for (const f of readdirSync(join(fixture, `slice-${n}`))) {
      const target = join(prepared.worktree, f.replace(/\.tpl$/, "").replace("-", "/"));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(fixture, `slice-${n}`, f), target);
    }
    sh("git", ["add", "-A"], { cwd: prepared.worktree });
    sh("git", ["commit", "-q", "-m", `Add part ${n} of the CSV export`], { cwd: prepared.worktree });
    const sliceDir = join(jobDir, "slices", String(n));
    mkdirSync(sliceDir, { recursive: true });
    for (const k of tasks[n]) writeFileSync(join(sliceDir, `task-${k}-report.md`), `Task ${k} done.\n`);
    writeFileSync(join(sliceDir, "result.json"), JSON.stringify({ status: "ready", tasks: tasks[n] }));
    vost(["slice-done", id, String(n)]);
    vost(["gate", id, String(n)]);
  }

  // 4. Final review with a prepared PASS, then publish.
  vost(["review-start", id]);
  const reviews = join(jobDir, "reviews", "round-1");
  mkdirSync(reviews, { recursive: true });
  writeFileSync(join(reviews, "reviewer-code.json"), JSON.stringify({ verdict: "pass", findings: [] }));
  vost(["review-done", id]);
  const published = vostJson(["publish", id]);
  check(published.state === "pr_review", "the job is in pr_review after publish");

  // 5. Assertions on GitHub.
  check(published.prs.length === 2, "two slices");
  for (const p of published.prs) prs.push(p.number);
  const view = (n) => JSON.parse(out("gh", ["pr", "view", String(n), "--json", "number,isDraft,state,baseRefName,headRefName,mergedAt,title,body"]));
  const [one, two] = prs.map(view);
  check(prs.length === 2, "two PRs were opened");
  check(one.isDraft && two.isDraft, "both PRs are drafts");
  check(one.state === "OPEN" && two.state === "OPEN" && !one.mergedAt && !two.mergedAt, "both PRs are open and none is merged");
  check(one.baseRefName === base, `the first PR targets ${base}`);
  check(two.baseRefName === one.headRefName, "the second PR targets the branch of the first");
  check(one.headRefName.startsWith("feature/") && two.headRefName.startsWith("feature/"), "branch names start with feature/");
  check(one.title === "CSV serializer" && two.title === "CSV exporter", "titles are the slice titles");
  check(![one.body, two.body].some((b) => b.includes(id) || b.includes(".vost") || b.includes(repo)), "bodies contain no job ID, .vost or local path");
  const listing = out("git", ["worktree", "list", "--porcelain"]);
  check([one, two].every((p) => listing.includes(`branch refs/heads/${p.headRefName}`)), "each slice has its own worktree");
  check(new Set(worktrees).size === 2, "the two worktrees are different folders");
  check(out("git", ["rev-parse", "HEAD"]) === mainHead && out("git", ["rev-parse", "--abbrev-ref", "HEAD"]) === base, "the main checkout is still on the same commit");
  check(out("git", ["status", "--porcelain"]) === "", "the main checkout has no changes");
  console.log(`PRs: https://github.com/${repoSlug}/pull/${prs.join(", https://github.com/" + repoSlug + "/pull/")}`);
} finally {
  if (!keep) {
    // The sandbox is cleaned: PRs closed with their remote branches, worktrees and local branches removed.
    for (const n of prs) sh("gh", ["pr", "close", String(n), "--delete-branch"], { must: false });
    for (const w of worktrees) sh("git", ["worktree", "remove", "--force", w], { must: false });
    for (const b of out("git", ["branch", "--list", `feature/e2e-${run}-*`], { must: false }).split("\n").map((l) => l.trim()).filter(Boolean)) {
      sh("git", ["branch", "-D", b], { must: false });
    }
  }
}
if (failures.length > 0) {
  console.error(`\n${failures.length} assertion(s) failed`);
  process.exit(1);
}
console.log("\nall assertions passed");
