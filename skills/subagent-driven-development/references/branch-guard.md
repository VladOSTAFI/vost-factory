# The Branch Guard

Part of vost:subagent-driven-development. Follow it in Setup,
before you dispatch Task 1: implementers commit on the branch you are on.

Run `git branch --show-current` in the slice's worktree. It must print the
slice's branch from the plan. If it prints `main`, `master`, the base branch
or anything else, stop: do not switch branches and do not create one. The CLI
owns branches, and the slice is blocked until it is fixed. Report BLOCKED
with the output.

| Excuse | Reality |
|--------|---------|
| "I'll just create the branch myself" | Branch names are fixed in the approved plan, and the factory never overwrites a branch it did not create. |
