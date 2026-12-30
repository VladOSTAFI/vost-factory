---
name: approve
description: Approve the design or plan that is waiting for you, or a protected file change. Only you can run this; the approval is recorded by the vost CLI, not by the model.
disable-model-invocation: true
argument-hint: "[job id | ticket | branch]"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" approve *) Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" submit *)
---

Result of the approval (recorded by the CLI before this message reached you):

```!
"${CLAUDE_PLUGIN_ROOT}/bin/vost" approve --ref-stdin <<'VOST_ARG'
$ARGUMENTS
VOST_ARG
```

Report that result to the user in one or two sentences: which document was approved, the new job state, and the SHA-256 shown. Then continue by state:

- **`plan`** (the design was approved): go straight on to the plan. Invoke the `vost:writing-plans` skill for this job. The job folder is the one printed above; `design.md` there is the approved spec, and `plan.md` goes next to it. When the plan is written and `"${CLAUDE_PLUGIN_ROOT}/bin/vost" submit <id>` has succeeded, ask the user to run `/vost:approve <id>`.
- **`queued`** (the plan was approved): say that the job is queued, then continue into the queue: invoke the `vost:run` skill. If it reports that another session already holds the runner lock, that session picks the job up; say so and stop. Do not start any implementation work yourself.
- **`building`** (a job that was blocked because a document changed after approval runs again): continue into the queue: invoke the `vost:run` skill, as for `queued`.
- **Any other state**: only report the result. If the output says another approval is needed (a changed design also needs the plan approved again), tell the user to run `/vost:approve <id>` again.

Do not run `vost approve` yourself and do not try to approve anything else. Approvals are the user's decision.
