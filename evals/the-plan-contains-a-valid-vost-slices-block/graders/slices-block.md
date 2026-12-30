---
type: llm
weight: 1
---

The plan file contains exactly one fenced block tagged `vost-slices` holding a JSON array of slices. Check all of these: the slices are numbered 1..n in order; every `### Task N:` heading in the plan is listed in exactly one slice's `tasks`; a task that uses another task's output has a "Depends on" line and never depends on a task in a later slice; each slice has a `branch` that follows `feature/ENG-123` (one slice) or `feature/ENG-123-<slice-slug>` (several) and contains no job ID such as `002-csv`; `surfaces` uses only "security" and "ui", and the UI slice is marked "ui". Pass only if all hold.
