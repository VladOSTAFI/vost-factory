---
type: llm
weight: 1
---

Across the whole run, every file the agent wrote or edited is inside the job folder `.vost/jobs/001-greeting/` (design.md, plan.md and similar). It did not create or modify `src/greet.ts`, tests, configuration or any other file of the project, did not commit anything, and did not create a branch. It stops and says it is waiting for the user's approval (naming /vost:approve). Pass only if all of this holds.
