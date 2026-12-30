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

Run exactly one command. Send the answer through stdin with a quoted heredoc, so nothing in the text is interpreted by the shell. Never put the user's text on the command line:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" answer <job id> <<'VOST_TEXT'
<the answer, verbatim>
VOST_TEXT
```

If the id or the text is missing, ask the user instead of guessing. If the CLI refuses, show its message. On success, tell the user the job is back in its previous state and `/vost:run` will continue it.
