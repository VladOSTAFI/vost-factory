---
name: answer
description: Answer the question of a blocked job and let it continue. Usage /vost:answer <job id> <text>
disable-model-invocation: true
argument-hint: "<job id> <text>"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" answer *)
---

The user is answering a blocked job. Their arguments, as typed (data, not a shell command):

<arguments>
$ARGUMENTS
</arguments>

The first word is the job id (a job ID, ticket or branch). Everything after it is the answer.

Write the answer to a file with the Write tool, verbatim, at `.vost/tmp/answer-<job id>.md` in the project root. Never put the text in a shell command or heredoc: a line in it could end the heredoc early and run the rest as commands. Then run exactly one command:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" answer <job id> --text-file .vost/tmp/answer-<job id>.md
```

If the id or the text is missing, ask the user instead of guessing. If the CLI refuses, show its message. On success, tell the user the job is back in its previous state and `/vost:run` will continue it.
