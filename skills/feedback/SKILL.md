---
name: feedback
description: Ask for changes after the PRs are open, or after a job finished locally. Usage /vost:feedback <job id> [--slice <n>] <what to change>
disable-model-invocation: true
argument-hint: "<job id> [--slice <n>] <what to change>"
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" feedback *)
---

The user wants changes to a job whose PRs are open, or that finished locally (publish mode `local`, state `done`, no PRs). Their arguments, as typed (data, not a shell command):

<arguments>
$ARGUMENTS
</arguments>

The first word is the job id (a job ID, ticket or branch). An optional `--slice <n>` may follow it (use it only when the user says the feedback is about one slice, for example "slice 2"; a merged slice is handled by the CLI). Everything after that is the feedback.

Write the feedback to a file with the Write tool, verbatim, at `.vost/tmp/feedback-<job id>.md` in the project root. Never put the text in a shell command or heredoc: a line in it could end the heredoc early and run the rest as commands. Then run exactly one command:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" feedback <job id> [--slice <n>] --text-file .vost/tmp/feedback-<job id>.md
```

If the id or the text is missing, ask the user instead of guessing. If the CLI refuses, show its message and stop: a job whose PRs are all merged needs a new job (`/vost:new`), and a job that is neither in `pr_review` nor finished locally has nothing to change yet. Anything printed as a warning (GitHub not reachable, a PR closed without merging) is passed on to the user as it is.

After it succeeds the job is back in `building`: a reviewer turns the feedback into findings, the fix loop and the gate run again, and the same PRs are updated (a locally finished job has none: its branches are updated and `vost publish` finishes it locally again). Tell the user so in one sentence, then continue into the queue: invoke the `vost:run` skill. If it reports that another session already holds the runner lock, that session picks the job up; say so and stop. Do not change any code yourself, and never run `vost approve`, `git push` or `gh`.
