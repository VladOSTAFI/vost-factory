# Resuming From an Existing Ledger

Part of vost:subagent-driven-development. The job's
`ledger.md` already has lines for this slice.

Tasks with a `Task <N>:
complete` line are DONE — do not re-dispatch them; resume at the first
task without one. A task whose last line is a fix round is mid-loop:
resume the loop at the next round. Lines under another slice's heading
are that slice's progress: leave them in place.
