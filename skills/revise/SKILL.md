---
name: revise
description: Send the design or the plan back for changes. Usage /vost:revise <job id> [--to design] <what to change>
disable-model-invocation: true
argument-hint: "<job id> [--to design] <what to change>"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" revise *) Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" submit *)
---

The user wants to send a document back for changes. Their arguments, as typed (data, not a shell command):

<arguments>
$ARGUMENTS
</arguments>

The first word is the job id (a job ID, ticket or branch). An optional `--to design` follows it (use it only when the user wants a plan under review sent all the way back to the design). Everything after that is the change request.

Write the change request to a file with the Write tool, verbatim, at `.vost/tmp/revise-<job id>.md` in the project root. Never put the text in a shell command or heredoc: a line in it could end the heredoc early and run the rest as commands. Then run exactly one command:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" revise <job id> [--to design] --text-file .vost/tmp/revise-<job id>.md
```

If the id or the text is missing, ask the user instead of guessing. If the CLI refuses, show its message. After it succeeds, tell the user the job went back to `design` or `plan` and start on the requested changes in the job folder (`revisions.md` there holds the request, and its path is printed by the command):

- back in `design`: invoke the `vost:brainstorming` skill, change `design.md` as requested (asking questions only where the request leaves something open), then run `"${CLAUDE_PLUGIN_ROOT}/bin/vost" submit <job id>` and ask the user to run `/vost:approve <job id>`;
- back in `plan`: invoke the `vost:writing-plans` skill, change `plan.md` (and its `vost-slices` block) as requested, then run `"${CLAUDE_PLUGIN_ROOT}/bin/vost" submit <job id>` and ask the user to run `/vost:approve <job id>`.

Never edit a document that is waiting for approval without sending it back first, and never run `vost approve`.
