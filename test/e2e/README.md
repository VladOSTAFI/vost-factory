# End-to-end test against GitHub

`run.mjs` runs a real two-slice job through the `vost` CLI against a sandbox repository on GitHub: init, new, two approvals, start, two slices built by hand, gate, final review with a prepared PASS, and `publish`. It then checks the PRs on GitHub. It is run by hand. It is not part of `npm test` or CI because it needs the network and a GitHub token, and it creates branches and draft PRs.

## Setup (once)

1. Create an empty sandbox repository on GitHub that you do not mind filling with branches, and enable stacked pull requests for it.
2. Install `gh` 2.90+ and the extension: `gh extension install github/gh-stack`. Run `gh auth login`.
3. Clone the sandbox and seed it with the fixture. Copy the files of `fixture/seed/` into the clone and drop the `.tpl` ending:
   `package.json`, `src/index.mjs`, `test/index.test.mjs`. Commit and push to `main`.
4. From this repository: `npm run build`.

## Run

```
VOST_E2E_REPO=/path/to/sandbox-clone VOST_E2E_CONFIRM=yes node test/e2e/run.mjs
```

Optional: `VOST_E2E_BASE` (default `main`), `VOST_E2E_KEEP=1` to leave the PRs, branches and worktrees in place for a look. The script never merges and never marks a PR ready; by default it closes the PRs (deleting their branches) and removes the worktrees at the end.

The sandbox clone must have `main` checked out, equal to `origin/main`, with no local changes.

## What it asserts

- two PRs, both drafts, open and not merged;
- the first PR targets the base branch and the second targets the branch of the first;
- every branch name starts with `feature/`, titles are the slice titles;
- the bodies contain no job ID, no `.vost` and no local path;
- each slice has its own worktree;
- the main checkout is on the same commit with no changes.

## Checking the orchestrator's reads

A full run must not make the orchestrator or a slice-lead read plugin files or `plan.md`. To verify it, run a real job through `/vost:run` (not this script, which drives the CLI by hand), then find the transcripts of the session and of its subagents under `~/.claude/projects/<project>/` and search the `Read` tool calls:

```
grep -h '"name":"Read"' ~/.claude/projects/<project>/<session>.jsonl ~/.claude/projects/<project>/<session>/subagents/agent-*.jsonl \
  | grep -E 'plan\.md|CLAUDE_PLUGIN_ROOT|/plugins/(cache|marketplaces)/'
```

The output must be empty for the session transcript and for every `slice-lead` transcript (the `agentType` is in the `agent-<id>.meta.json` next to it). Reads of the brief, of source files in the worktree and of the job's own documents are fine for slice agents. Also check that no tool result in the run says permission was denied for a plugin file.

`fixture/` holds the seed project, the factory config, the design and plan (the plan has a `{{RUN}}` placeholder that makes branch names unique per run), and the files each slice commits (`src-csv.mjs.tpl` goes to `src/csv.mjs`).

Because `gh stack` could not be run when the CLI was written (see the S5 notes), the first run is also the check of its real behaviour: `gh stack init`, `submit --auto` and the shape of `gh stack view --json`.
