---
name: approve
description: Approve the design or plan that is waiting for you, or a protected file change. Only you can run this; the approval is recorded by the vost CLI, not by the model.
disable-model-invocation: true
argument-hint: "[job id | ticket | branch]"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" approve *)
---

Result of the approval (recorded by the CLI before this message reached you):

```!
"${CLAUDE_PLUGIN_ROOT}/bin/vost" approve --ref-stdin <<'VOST_ARG'
$ARGUMENTS
VOST_ARG
```

Report that result to the user in one or two sentences: which document was approved, the new job state, and the SHA-256 shown. If the new state is `plan`, say the next step is writing `plan.md`; if it is `queued`, say the job is in the queue.

Do not run `vost approve` yourself and do not try to approve anything else. Approvals are the user's decision.
