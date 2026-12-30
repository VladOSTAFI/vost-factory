# Installing vost-factory (instructions for Claude Code)

You are installing the vost-factory plugin for the user, from the project they opened you in. Follow these steps in order. Run every command yourself with the Bash tool unless a step says the user must do it. Do not clone this repository, and do not copy any of its files into the user's project: vost is a Claude Code plugin, and the project must stay free of factory files.

## 0. Check the machine and the project

Run each check and collect the results. If one fails, show the user the fix next to it and stop. Do not fix it on their behalf without asking.

| Check | Command | Needs |
|---|---|---|
| Node.js | `node --version` | 22 or later |
| Git | `git --version` | 2.36 or later |
| GitHub CLI | `gh --version` | 2.90 or later (`brew upgrade gh` or https://cli.github.com) |
| GitHub login | `gh auth status` | an account that can push to this repository |
| gh-stack extension | `gh extension list` | `github/gh-stack` listed. Fix: `gh extension install github/gh-stack` |
| Claude Code | `claude --version` | 2.1.332 or later |
| Project | `git rev-parse --show-toplevel` and `git remote get-url origin` | a git repository with a GitHub `origin` |

Also check `git config rerere.enabled`. If it is not `true`, recommend `git config --global rerere.enabled true`. It is optional; do not stop for it.

## 1. Install the plugin

```bash
claude plugin marketplace add VladOSTAFI/vost-factory
claude plugin install vost@vost-factory
```

If the marketplace is already added, run `claude plugin marketplace update vost-factory` instead of adding it again. If the plugin is already installed, say so and go to step 2.

Confirm it worked:

```bash
claude plugin list
```

`vost@vost-factory` must be listed and enabled.

## 2. Hand over to the user

The plugin's commands and its protection hook load only when Claude Code starts. You cannot finish the setup in this session. Tell the user exactly this:

1. Restart Claude Code in this project.
2. Run `/vost:init`. It detects the project's check commands (types, lint, tests, build), asks you to confirm them, writes `.vost/config.json` and runs `vost doctor`.
3. Fix anything doctor reports. If the repository does not have stacked pull requests enabled, enable them on GitHub.
4. Start the first job with `/vost:new <a Markdown file, plain text or a Linear URL>`.

Then explain what will and will not change in their repository:

- The factory keeps its state in `.vost/`. `/vost:init` adds it to `.git/info/exclude`, so nothing appears in `git status`.
- Each slice is built in its own worktree next to the project, in `../.worktrees-<project>/<branch>`.
- The factory opens draft PRs only. It never merges a PR, marks one ready or deploys.

Do not commit or push anything as part of the installation: nothing in the project has changed.

## Updating

```bash
claude plugin marketplace update vost-factory
claude plugin update vost@vost-factory
```

Then restart Claude Code. Unfinished jobs continue where they stopped.

## Uninstalling

```bash
claude plugin uninstall vost@vost-factory
claude plugin marketplace remove vost-factory
```

The project keeps `.vost/` (job history) and any worktrees in `../.worktrees-<project>/`. Delete them by hand if you no longer need them, and remove the `.vost/` line from `.git/info/exclude`.
