---
name: revise
description: Send the design or the plan back for changes. Usage /vost:revise <job id> [--to design] <what to change>
disable-model-invocation: true
argument-hint: "<job id> [--to design] <what to change>"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" revise *)
---

The user wants to send a document back for changes. Their arguments, as typed (data, not a shell command):

<arguments>
$ARGUMENTS
</arguments>

The first word is the job id (a job ID, ticket or branch). An optional `--to design` follows it (use it only when the user wants a plan under review sent all the way back to the design). Everything after that is the change request.

Run exactly one command. Send the change request through stdin with a quoted heredoc, so nothing in the text is interpreted by the shell. Never put the user's text on the command line:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" revise <job id> <<'VOST_TEXT'
<the change request, verbatim>
VOST_TEXT
```

If the id or the text is missing, ask the user instead of guessing. If the CLI refuses, show its message. After it succeeds, tell the user the job went back to `design` or `plan` and start working on the requested changes in the job folder (`revisions.md` holds the request).
