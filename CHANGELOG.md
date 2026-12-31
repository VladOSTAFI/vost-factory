# Changelog

## 1.2.0

- Dashboard redesign, using the Covecta design-system tokens (light and dark): a board of cards with the state in plain words, a progress bar per slice, and what waits for you. A "Needs you" filter shows only jobs that wait for you.
- Job details open in a right sidebar: what the job waits for, with the `/vost:*` commands to copy; an overview; each slice with its gate result, branch and PR; and the job's files in tabs. Esc or the close button returns to the board. The open job is kept in the URL, so links and Back work.
- The refresh keeps scroll position, focus and the selected tab, and redraws the sidebar only when the job changed.
- A logo (stacked commits, in indigo), in the dashboard's top bar, as its tab icon, in the README and in `assets/`.

## 1.1.0

- Projects with several applications: a check can set `cwd` (the folder it runs in, relative to the repository root) and `paths` (globs). The gate runs a check with `paths` only when the slice changed a matching file, and reports it as `skipped` otherwise; skipped checks count as passed. The baseline still runs every check. A missing `cwd` is an environment problem, and both fields must stay inside the repository.
- `/vost:init` detects monorepos: root `package.json` scripts still win (turbo, nx, `pnpm -r`); without them, every npm/pnpm/yarn/bun workspace member (from `workspaces` or `pnpm-workspace.yaml`) and every separate Node or Python application (top-level folders and the children of `apps/`, `packages/`, `services/`, `libs/`, `projects/`, `modules/`) gets its own checks, named `<folder>-<check>`, with `cwd` set and `paths` covering the application, the workspace packages it depends on, and the root manifest and lockfile. Separate applications are installed in their own folders (`cd <dir> && ...` in `setup`).
- Existing configs are unchanged: both fields are optional.

## 1.0.0

- Feedback after the PRs are open: `/vost:feedback <id> <text>` saves the text, syncs the stack with `gh stack sync` (checking the real state of the branches, because `sync` can exit 0 and change nothing), rebases the open slices onto the base when lower PRs were squash-merged, has `reviewer-code` turn the text into findings per open slice, runs the fix loop with a fresh round counter, and updates the same PRs. Feedback about a merged slice goes to the lowest open slice. With every PR merged it is refused with advice to create a new job.
- Refresh from GitHub at the start of `status`, `run` and `feedback`: a merged PR marks its slice `merged`; when all are merged the job is `done` and clean worktrees are removed (dirty ones are kept and listed). A PR closed without merging is reported. When GitHub is unreachable the last known state is shown with a warning.
- Merged slices are skipped by restack, review and publish.
- README: requirements, installation, updating, a complete example, configuration, branch protection and known limitations.
- Job files written by 0.1.0 load and continue unchanged (the new fields are optional).

## 0.1.0

First complete path from requirements to PRs:

- Job store with atomic writes, transitions and events; approvals bound to the SHA-256 of the document; protected-file approvals; blocking with a question in `blocked.md`.
- Intake from a Markdown file, text or a Linear ticket; design and plan conversations with `vost:` ports of the superpowers skills; plan validation with machine-readable slices.
- One git worktree per slice outside the repository; setup, baseline checks and the gate (per-check timeouts, process-tree kill, protected paths).
- Runner lock, a pure `next` that tells the orchestrator what to start, slice agents, task reviewers, final reviewers (code, security, UI), the fix loop and restack through `gh stack`.
- Publishing of draft PRs in stack order, safe to run again; PR titles and bodies without the job ID.
- Cost per job from Claude Code transcripts, a cost limit, and a read-only dashboard.
- A `PreToolUse` hook that denies approvals and publishing commands to the model.
