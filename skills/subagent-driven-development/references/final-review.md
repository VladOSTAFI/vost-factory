# Finishing the Slice

Part of vost:subagent-driven-development. Every task of the slice is
complete.

There is no whole-branch review here: the `vost` CLI runs the gate for the
slice, and the final reviewers review the whole stack. This skill has no
finishing step. It does not merge, push, open a PR, or clean up worktrees.

Before you report:

- Read the sections of the plan that follow your slice's last task up to the
  next slice heading, and run any check they name for this slice.
- Make sure every task's commits are on the slice branch and the worktree is
  clean (`git status` shows nothing).
- Collect every ledger line containing `Ruling:` and every
  `minor (deferred)` line for this slice. Return them under "Rulings I made"
  and "Deferred minors", each ruling with what it costs if wrong. Both lists
  are exhaustive. Decisions also stay in the job's `ledger.md`; the PR
  description carries them later.

Return one status line (DONE, DONE_WITH_CONCERNS or BLOCKED) and write the
details to the file the dispatch named.
