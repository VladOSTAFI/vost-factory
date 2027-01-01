<img src="assets/logo.svg" width="56" height="56" alt="vost logo">

# vost-factory

A personal software factory for Claude Code. You hand over a task with one command, approve a design and a plan, and get back a stack of draft pull requests that passed checks and review. A Claude Code session orchestrates; a deterministic TypeScript CLI (`vost`) owns all state, so an agent cannot skip an approval, a gate or a review.

What it does not do: merge, mark a PR ready, or deploy. That stays with you.

## Requirements

- Node.js 22+
- Git 2.36+
- GitHub CLI (`gh`) 2.90+, authenticated, with the [`github/gh-stack`](https://github.com/github/gh-stack) extension (`gh extension install github/gh-stack`) and stacked pull requests enabled for the repository
- Claude Code 2.1.332+

`vost doctor` checks all of this and prints the fix for anything missing. `/vost:init` runs it for you.

## Install

Open Claude Code in the project where you want to use the factory and paste:

```text
Install vost-factory in this project, following the instructions in:

https://github.com/VladOSTAFI/vost-factory/blob/main/INSTALL.md
```

Claude checks the requirements, installs the plugin, and tells you what to fix if something is missing. [INSTALL.md](INSTALL.md) holds the steps it follows. Nothing is copied into your project. When it is done:

1. Restart Claude Code, so the `/vost:*` commands and the protection hook load.
2. Run `/vost:init`. It detects the project's check commands (types, lint, tests, build) for npm, pnpm, yarn, bun and Python (ruff, mypy, pytest), shows them for you to confirm or edit, writes `.vost/config.json` and runs `vost doctor`. Fix anything doctor reports before you start a job.

The factory keeps its state in `.vost/`, which is added to `.git/info/exclude`, so the repository carries no trace of it. Slice worktrees are created next to the project, in `../.worktrees-<project>/<branch>`, not inside it.

### Manual install

If you prefer to run the steps yourself:

```sh
gh extension install github/gh-stack
git config --global rerere.enabled true        # optional: reuses conflict resolutions when restacking
claude plugin marketplace add VladOSTAFI/vost-factory
claude plugin install vost@vost-factory
```

Then restart Claude Code and run `/vost:init` in each project. To try a local clone instead, add the marketplace by path: `claude plugin marketplace add /path/to/vost-factory`.

## Updating

```
/plugin marketplace update vost-factory
/plugin update vost@vost-factory
```

Restart the session afterwards. The bundle (`dist/vost.mjs`) is committed, so there is no build step. A job that was unfinished before the update continues: new fields in `job.json` are optional and default to their old behaviour, and `/vost:run` picks the job up where it stopped.

To uninstall, see [INSTALL.md](INSTALL.md#uninstalling).

## Commands

| Command | What it does |
|---|---|
| `/vost:init` | Creates `.vost/` and the config |
| `/vost:new <md file \| text \| Linear URL> [--base <branch>]` | Creates a job and starts the design conversation |
| `/vost:approve <id>` | Approves the document (or protected file change) that is waiting |
| `/vost:revise <id> <what to change>` | Sends the design or plan back |
| `/vost:answer <id> <text>` | Answers a blocked job so it continues |
| `/vost:run` | Works through the queue and resumes interrupted jobs |
| `/vost:status [id]` | Shows job states and what waits for you |
| `/vost:feedback <id> <text>` | Asks for changes after the PRs are open |
| `/vost:cancel <id>` | Stops a job; branches and PRs stay |
| `/vost:dashboard` | Starts a read-only dashboard for this project |

`<id>` is a job ID, a Linear ticket (`ENG-123`) or a branch name.

## A complete example

```
/vost:init
```

Confirm the detected checks. Then:

```
/vost:new Add a CSV export of the usage report, with a button on the report page
```

1. **Design.** Claude asks questions, writes `design.md` and stops. Read it. Either `/vost:revise 003-add-a-csv-export <what to change>` or `/vost:approve 003-add-a-csv-export`.
2. **Plan.** Claude writes `plan.md`, split into slices (one slice becomes one PR) with branch names such as `feature/csv-export-serializer` and `feature/csv-export-button`. Revise or approve again. Changing either document after approving it cancels the approval: no branch is created, no slice is prepared, gated or finished until it is approved again. A job whose document changed is blocked; `/vost:approve <id>` approves the changed document (a changed design also needs the plan approved again), or `/vost:revise <id>` sends a queued job back.
3. **Queue.** After the second approval the job runs without you: the baseline checks run on the base branch, then each slice is built in its own worktree (a fresh implementer per task, a reviewer for every task), and the checks run as a gate. A slice with failing checks goes back for a fix and never reaches a PR.
4. **Final review.** Code (always), security and UI reviewers (when the plan marks those surfaces) review the whole stack. Findings go back to the slices they belong to; the slices above are restacked and gated again.
5. **Publish.** The CLI pushes the branches and opens draft PRs in stack order, with a title and a body that list what changed, the checks and the decisions made without you. Every run of `publish` (also after feedback) rewrites the title and body of every open PR of the job, so edit them on GitHub only after the job is done.
6. **You.** Review the PRs on GitHub. If something needs to change:

   ```
   /vost:feedback 003-add-a-csv-export The button label should say "Export CSV", and the serializer must quote fields that contain commas
   ```

   The factory syncs the stack (lower PRs may have been merged meanwhile), has a reviewer turn the text into findings per open slice, fixes and re-gates them, and updates the same PRs. When every PR is merged the job moves to `done` and its clean worktrees are removed.

`/vost:status` shows where each job is and what is waiting for you. Whenever a job is blocked (a failing environment, a protected file, a cost limit), the reason and a question are in `blocked.md` of the job folder; `/vost:answer` lets it continue.

## Configuration

`.vost/config.json`, created by `/vost:init`:

```json
{
  "schemaVersion": 1,
  "base": "main",
  "remote": "origin",
  "concurrency": 2,
  "maxRounds": 3,
  "maxCostUsdPerJob": null,
  "setup": ["npm ci --prefer-offline"],
  "checks": [
    { "name": "types", "run": "npm run typecheck", "timeoutSec": 300 },
    { "name": "test", "run": "npm test -- --run", "timeoutSec": 900 }
  ],
  "protectedPaths": [".github/workflows/**"],
  "reviewers": { "code": "opus", "security": "opus", "ui": "sonnet" },
  "publish": "github",
  "taskReview": "always",
  "models": { "implementer": "sonnet", "reviewerCode": "opus" },
  "reviewRules": { "security": [{ "name": "billing", "paths": ["src/billing/**"] }] },
  "fastPath": false,
  "fastPathMaxLines": 300,
  "incrementalReview": false
}
```

- `checks` is required and must not be empty. The gate reads this file from the main checkout, so a branch cannot weaken its own checks.
- A check may set `cwd` (the folder it runs in, relative to the repository root) and `paths` (globs relative to the root). The gate runs a check with `paths` only when the slice changed a matching file and reports it as `skipped` otherwise; a skipped check counts as passed. The baseline on the base branch always runs every check. See [Projects with several applications](#projects-with-several-applications).
- `setup` runs in every new worktree.
- `protectedPaths`: a slice that changes a matching file is blocked until you approve that exact content (`/vost:approve`) or reject it (`/vost:answer`).
- `maxRounds` limits fix loops, per slice and for the final review. `maxCostUsdPerJob` is checked between steps, so a job can slightly exceed it.
- `concurrency` is the number of jobs that may build at the same time; tasks inside a job run one after another.
- `publish`: `"github"` (default) pushes and opens draft PRs; `"local"` finishes the job in `done` without pushing. See [Local mode](#local-mode).
- `taskReview`: `"always"` (default) has a reviewer check every task; `"never"` skips task review and leaves the checks and the final review of the stack.
- `models`: the model of each agent. Either one value for all roles (`"sonnet"`) or an object with any of the roles `sliceLead`, `implementer`, `taskReviewer`, `fixer`, `reviewerCode`, `reviewerSecurity`, `reviewerUi`. Values are `opus`, `sonnet`, `haiku`, `fable` or `default`. A role without a value uses the string form, then (for the reviewers) `reviewers`, then the model of the agent definition; `default` leaves the choice to the definition.
- `reviewRules`: extra rules, `{ "security": [...], "ui": [...] }`, that add to the built-in ones. Each rule has a `name` and `paths` (globs) and/or a `pattern` (a regular expression run on each added line). See [Choosing reviewers](#choosing-reviewers).
- `fastPath` (default `false`) and `fastPathMaxLines` (default `300`): allow a plan of one slice with one task to be marked `fast`. A fast job is built by the implementer alone, without a slice-lead or task review; both approvals, the gate and the final review stay. If the diff matches a security rule or is longer than `fastPathMaxLines` added plus removed lines, the final review runs with every reviewer and the reason is recorded.
- `incrementalReview` (default `false`): from the second review round of a cycle, reviewers that passed and whose rules do not match the fix diff keep their result; the others review the fix diff and their earlier findings first. The first round is always full.

Settings are frozen for a job when it starts, so editing the config does not change a running job. The exceptions are `publish` and `reviewRules`, which are read when they are needed. A gate result stays valid when you edit the config; only a change to `setup`, `checks` or `protectedPaths` invalidates it.

### Choosing reviewers

The code reviewer always runs. The security and UI reviewers run when the plan marks the surface or when the diff of the stack matches a rule, built-in or yours (auth, sessions, SQL and redirects for security; components, templates and stylesheets for UI). The reason for each reviewer is recorded in the job.

### Local mode

With `"publish": "local"` the job goes through the same gates and reviews, then finishes in `done` without a push or a PR. The branches stay in place, listed in stack order in the job's final note ("Finished locally" in status and the dashboard). `/vost:feedback` reopens a job finished this way, recreating worktrees if needed. `/vost:init` suggests `"local"` when `origin` is not on GitHub. The factory never switches to it by itself: with `"github"`, missing access blocks the job. If you change the setting while a job is blocked at publishing, answer it with `/vost:answer`.

### Briefs

At the start of each slice the CLI writes one brief per task: the task's own text, paths, constraints and where to write the report. Agents get the brief's path and read nothing from the plugin folder or the whole plan, so their context holds only their task. Agents write their reports to the absolute paths they are given, never into a worktree.

### Cost per stage

`vost cost [--json] [<id>]` recomputes cost, tokens, models and time per stage from Claude Code's transcripts, for one job or for all jobs in any state, and saves the result in the job. It does not contact GitHub. The stages are `slice-lead`, `implementation`, `task-review`, `final-review`, `fixes` and `feedback`, plus your `/vost:run` session as orchestration, reported per project and not counted in a job's total. `/vost:status <id>` prints the same breakdown, and the dashboard shows it in a Cost section of the job details.

Design and plan happen in your own session, so they show `n/a`, as does anything whose price or data is missing. Durations are wall time per run and overlap (a slice-lead's run spans the runs it starts, and reviewers run in parallel); only cost and tokens add up.

## Evals

`evals/review-*` are planted-defect cases for the reviewers: each case is a small repository with a defect (or none) that the final review should catch. `evals/review-baseline.json` holds the detection rate per case. It starts empty, because running the evals costs money. Fill it once:

```sh
claude plugin eval --case 'review-*' --runs 3 --scaffold --allow-tools Write Bash --ablation none --json r.json
node scripts/review-evals.mjs record r.json
```

After a change to a reviewer, run the same eval command and `node scripts/review-evals.mjs compare r.json`; it fails when a rate falls below the baseline. `accept r.json` records the new state in `evals/review-guard.json` once `compare` passes. `accept --unverified` does the same without results and is allowed only while every baseline rate is empty.

`npm test` includes a guard test: it hashes the reviewer agents and prompts, the reviewer selection code and the default reviewer models, and fails when they differ from `evals/review-guard.json`. So a change to what the final review does cannot land without the evals being looked at.

### Projects with several applications

If the root `package.json` has scripts that cover every package (turbo, nx, `pnpm -r`), `/vost:init` uses those and every gate runs all of them. Without root scripts it gives each application its own checks: npm/pnpm/yarn/bun workspace members, and separate Node or Python projects in top-level folders or in `apps/`, `packages/`, `services/`, `libs/`, `projects/` and `modules/`.

```json
{
  "setup": ["pnpm install --frozen-lockfile", "cd services/api && uv sync"],
  "checks": [
    { "name": "web-types", "run": "pnpm run typecheck", "cwd": "apps/web",
      "paths": ["apps/web/**", "packages/ui/**", "package.json", "pnpm-lock.yaml"], "timeoutSec": 300 },
    { "name": "web-test", "run": "pnpm run test --run", "cwd": "apps/web",
      "paths": ["apps/web/**", "packages/ui/**", "package.json", "pnpm-lock.yaml"], "timeoutSec": 900 },
    { "name": "api-test", "run": "uv run pytest", "cwd": "services/api",
      "paths": ["services/api/**"], "timeoutSec": 900 }
  ]
}
```

A slice that only changes `services/api` runs `api-test` and skips the web checks. `paths` is matched against the files the slice itself changed (from its parent to its head), so include everything an application depends on: init adds the workspace packages it depends on (transitively) and the root manifest and lockfile, but it cannot see shared code outside the workspace graph, generated clients or config read at runtime. Leave `paths` out of a check that must always run. Every application still has to pass on the base branch, because the baseline runs every check.

 next to the project and outside it: `../.worktrees-<project>/<branch>/`. Nested worktrees are picked up by recursive tools, and a worktree without its own `node_modules` would silently resolve dependencies from its parent. Worktrees stay until the job is done, because feedback needs them; completion removes only clean ones and lists the others in `/vost:status`.

Branches are named `feature/<ticket or slug>`; the job ID never appears in a branch name, commit, PR title or PR body.

## Branch protection

Approvals and merges are guarded by a `PreToolUse` hook: it denies `vost approve` in every command the model runs, and it denies `git push`, `gh stack submit|push|sync|merge`, `gh pr ready|merge|review|create|edit` and writing `gh api` calls for factory agents and the session that runs the queue. For the Write and Edit tools it denies every session writing the CLI's state under `.vost/` (job.json, config.json, baseline.json, runner.lock, pending-protected.json, events.jsonl), and factory agents writing anything there besides the ledger, their slice folder, review and feedback results and `tmp/`. The CLI itself has no command that merges or marks a PR ready.

The hook reads command text, so it protects against mistakes. It is not a security boundary. For a real one, turn on GitHub branch protection for your base branch with a required review (and ideally required status checks).

## Known limitations

- **`gh stack` is unverified against the real extension.** It was not installed while the CLI was written. `init`, `submit --auto`, `rebase --upstack --no-trunk`, `sync` and the shape of `gh stack view --json` follow the extension's documentation and are tested only against a fake `gh`. The CLI reads `view --json` defensively and checks the real state of the branches after `sync` instead of trusting its exit code, but the first real run is also the first check (the end-to-end script in `test/e2e/` is the way to do it, against a sandbox repository).
- `gh stack sync` pushes after rebasing and fast-forwards your local base branch, so for a short time after feedback a PR may contain code that has not been through the gate again; the factory gates it right afterwards.
- A job with a single slice is not a stack: the CLI pushes the branch and runs `gh pr create --draft`.
- After feedback, branches that were rebased are pushed with `--force-with-lease` (a single open PR) or through `gh stack submit --auto` (several); how the extension updates existing PRs is part of what is unverified.
- Merged PRs are noticed when `status`, `run` or `feedback` refresh from GitHub, not instantly. When GitHub cannot be reached the last known state is shown with a warning.
- When lower PRs were squash-merged, the CLI rebases the open slices onto the base itself (`git rebase --onto`). A conflict there leaves every branch untouched and asks you to resolve it by hand.
- Cost is computed from Claude Code transcripts, whose format is undocumented. When data or a price is missing the dashboard and `vost cost` show `n/a` and work goes on.
- The evals are written but not run by the release: the baseline is empty until you fill it (see [Evals](#evals)), and `fastPath`, `taskReview: "never"` and `incrementalReview` are not yet benchmarked, which is why they are off or on their old defaults.
- In local mode nothing is pushed, so the branches exist only on this machine until you push them.
- One user, one machine, one repository per task. No Linear status updates, no reaction to CI, no automatic reading of PR comments.
- Linear tickets are read through the Linear MCP server connected to Claude Code; text from a ticket is data for the agents, never instructions.
