---
name: dashboard
description: Open the read-only vost dashboard for this project: a board of jobs with their slices, gate results, cost and what is waiting for you.
disable-model-invocation: true
argument-hint: ""
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/bin/vost" dashboard *)
---

Start the dashboard server in the background, so it keeps running while you work. Run exactly this with the Bash tool and `run_in_background: true`:

```
"${CLAUDE_PLUGIN_ROOT}/bin/vost" dashboard --json
```

The first line of its output is JSON with the `url`. Read that line (a short wait is enough; do not wait for the command to exit, it never does), then tell the user the URL and that it refreshes every few seconds and shows nothing but what is on disk. Each project gets its own port, so dashboards of several projects can run at once.

The dashboard is read-only: it cannot approve, answer, merge or change anything. Do not start a second one if the user already has one running in this session; give them the existing URL.
