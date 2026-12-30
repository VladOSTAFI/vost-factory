---
name: cancel
description: Stop a job. Its branches and PRs stay as they are.
disable-model-invocation: true
argument-hint: "<job id | ticket | branch>"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" cancel *)
---

Result (the CLI already ran):

```!
"${CLAUDE_PLUGIN_ROOT}/bin/vost" cancel --ref-stdin <<'VOST_ARG'
$ARGUMENTS
VOST_ARG
```

Tell the user the result in one sentence. Do nothing else: do not delete branches, worktrees or PRs.
