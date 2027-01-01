import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { decide, type HookInput } from "../src/hook.js";
import type { RunnerLock } from "../src/lock.js";
import { makeRepo } from "./helpers.js";

const bash = (command: string, extra: Partial<HookInput> = {}): HookInput => ({
  session_id: "S1",
  tool_name: "Bash",
  tool_input: { command },
  ...extra,
});
const agent = { agent_type: "vost:slice-lead" };
const lock: RunnerLock = { pid: process.pid, sessionId: "S1", startedAt: "t" };

describe("decide", () => {
  it("denies vost approve from any session", () => {
    for (const c of [
      'vost approve 003-x',
      '"/plugin/bin/vost" approve 003-x',
      "FOO=1 env -i /abs/path/bin/vost approve",
      "cd x && node dist/vost.mjs approve 1",
      "echo hi; bash -c 'vost approve'",
      "echo $(vost approve)",
      "sh -c \"/p/bin/vost approve 1\"",
    ]) {
      expect(decide(bash(c), null), c).toMatchObject({ deny: true });
      expect(decide(bash(c, agent), null), c).toMatchObject({ deny: true });
    }
  });

  it('denies "cd x && git push" from a vost agent', () => {
    const d = decide(bash("cd x && git push", agent), null);
    expect(d).toMatchObject({ deny: true });
    expect((d as { reason: string }).reason).toContain("git push");
  });

  it("allows git push in a user session that holds no lock", () => {
    expect(decide(bash("git push origin main"), null)).toEqual({ deny: false });
    expect(decide(bash("git push"), { ...lock, sessionId: "OTHER" })).toEqual({ deny: false });
  });

  it("denies gh pr ready in the session that holds runner.lock", () => {
    expect(decide(bash("gh pr ready 12"), lock)).toMatchObject({ deny: true });
  });

  it("denies every publishing command for agents and the lock holder", () => {
    for (const c of [
      "git push",
      "git -C ../x push --force",
      "/usr/bin/git push",
      "GIT_X=1 git push",
      "gh stack submit --auto",
      "gh stack push",
      "gh stack sync",
      "gh stack merge",
      "gh pr ready",
      "gh pr merge 3 --squash",
      "gh pr review 3 --approve",
      "gh -R o/r pr merge 3",
      "make && ( git push )",
      "git fetch | cat\ngit push",
      "echo `git push`",
      "git status || git push",
    ]) {
      expect(decide(bash(c, agent), null), c).toMatchObject({ deny: true });
      expect(decide(bash(c), lock), c).toMatchObject({ deny: true });
    }
  });

  it("allows harmless commands even for agents", () => {
    for (const c of [
      "git commit -m \"document git push\"",
      "git commit -m 'gh pr merge && vost approve'",
      "echo 'git push'",
      "git status",
      "gh pr view 3",
      "gh stack view --json",
      "gh api repos/o/r/pulls",
      "gh api -X GET repos/o/r/pulls",
      "gh api --method=get repos/o/r",
      "gh api graphql -f query='query { viewer { login } }'",
      "git log --grep=push",
      "vost status",
      "# git push",
      "grep -r \"vost approve\" docs",
    ]) {
      expect(decide(bash(c, agent), lock), c).toEqual({ deny: false });
    }
  });

  it("I6: denies gh pr create|edit and writing gh api calls for agents and the lock holder", () => {
    for (const c of [
      "gh pr create --draft",
      "gh pr edit 3 --title x",
      "gh api -X POST repos/o/r/pulls",
      "gh api --method PATCH repos/o/r/pulls/3",
      "gh api -XDELETE repos/o/r/git/refs/heads/x",
      "gh api --method=put repos/o/r/pulls/3/merge",
      "gh api repos/o/r/issues/1/comments -f body=hi",
      "gh api repos/o/r/pulls --input body.json",
      "gh api graphql -f query='mutation { markPullRequestReadyForReview(input:{}) { clientMutationId } }'",
    ]) {
      expect(decide(bash(c, agent), null), c).toMatchObject({ deny: true });
      expect(decide(bash(c), lock), c).toMatchObject({ deny: true });
      expect(decide(bash(c), null), c).toEqual({ deny: false });
    }
  });

  it("ignores non-Bash tools and inputs without a command", () => {
    expect(decide({ tool_name: "Write", tool_input: { command: "git push" }, ...agent }, null)).toEqual({ deny: false });
    expect(decide({ tool_name: "Read", tool_input: { file_path: "/p/.vost/jobs/001-x/job.json" }, ...agent }, null)).toEqual({ deny: false });
    expect(decide({ tool_name: "Bash" }, null)).toEqual({ deny: false });
    expect(decide({ tool_name: "Bash", tool_input: { command: 5 } }, null)).toEqual({ deny: false });
  });
});

describe("vost hook pre-tool-use", () => {
  async function hook(cwd: string, stdin: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["hook", "pre-tool-use"], { cwd, out: (s) => out.push(s), err: (s) => err.push(s), stdin: async () => stdin });
    return { code, out: out.join(""), err: err.join("") };
  }

  it("malformed hook input denies nothing and logs to stderr", async () => {
    const repo = makeRepo();
    for (const bad of ["", "not json", "[1,2]", "null"]) {
      const r = await hook(repo, bad);
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain("hook");
    }
  });

  it("emits the Claude Code deny JSON on stdout with exit 0", async () => {
    const repo = makeRepo();
    const r = await hook(repo, JSON.stringify(bash("vost approve 1", { cwd: repo })));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/approve/);
  });

  it("emits nothing when allowed, and reads runner.lock from the project", async () => {
    const repo = makeRepo();
    expect((await hook(repo, JSON.stringify(bash("git push", { cwd: repo })))).out).toBe("");
    mkdirSync(join(repo, ".vost"));
    writeFileSync(join(repo, ".vost", "runner.lock"), JSON.stringify(lock));
    const r = await hook(repo, JSON.stringify(bash("git push", { cwd: repo })));
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe("deny");
    // a lock whose process is gone does not protect anything
    writeFileSync(join(repo, ".vost", "runner.lock"), JSON.stringify({ ...lock, pid: 2147483646 }));
    expect((await hook(repo, JSON.stringify(bash("git push", { cwd: repo })))).out).toBe("");
  });

  it("denies for agents outside any git repository too", async () => {
    const r = await hook("/", JSON.stringify(bash("git push", { cwd: "/", ...agent })));
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("heredocs", () => {
  const agent = { agent_type: "vost:slice-lead" };
  it("a heredoc inside $(...) with an apostrophe does not hide a later git push", () => {
    const c = "git commit -m \"$(cat <<'EOF'\nit's done\nEOF\n)\" && git push";
    expect(decide(bash(c, agent), null)).toMatchObject({ deny: true });
  });
  it("heredoc body text is data, not commands", () => {
    const c = "vost answer x <<'T'\nvost approve it\ngit push\nT";
    expect(decide(bash(c, agent), null)).toEqual({ deny: false });
  });
  it("commands after the heredoc are still scanned; unquoted bodies scan substitutions", () => {
    expect(decide(bash("cat <<T\nhello\nT\ngit push", agent), null)).toMatchObject({ deny: true });
    expect(decide(bash("cat <<T\nx $(vost approve 1)\nT", agent), null)).toMatchObject({ deny: true });
    expect(decide(bash("cat <<'T'\nx $(vost approve 1)\nT", agent), null)).toEqual({ deny: false });
    expect(decide(bash("cat <<-T\n\tbody\n\tT\nvost approve 1", agent), null)).toMatchObject({ deny: true });
  });
});

describe("I6: file tools under .vost/", () => {
  const V = "/w/app/.vost";
  const write = (file: string, extra: Partial<HookInput> = {}, tool = "Write"): HookInput => ({ session_id: "S1", tool_name: tool, tool_input: tool === "NotebookEdit" ? { notebook_path: file } : { file_path: file }, cwd: "/w/app", ...extra });

  it("denies every session writing the CLI's state files", () => {
    for (const f of [`${V}/jobs/001-x/job.json`, `${V}/config.json`, `${V}/baseline.json`, `${V}/runner.lock`, `${V}/jobs/001-x/pending-protected.json`, `${V}/jobs/001-x/events.jsonl`, `${V}/jobs/001-x/action-failure.json`, ".vost/config.json"]) {
      for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
        expect(decide(write(f, {}, tool), null, V), `${tool} ${f}`).toMatchObject({ deny: true });
        expect(decide(write(f, agent, tool), null, V), `${tool} ${f}`).toMatchObject({ deny: true });
      }
    }
  });

  it("lets the main session write the documents and tmp files the skills name", () => {
    for (const f of [`${V}/jobs/001-x/design.md`, `${V}/jobs/001-x/plan.md`, `${V}/tmp/answer-001-x.md`, "/w/app/src/index.ts"]) {
      expect(decide(write(f), null, V), f).toEqual({ deny: false });
    }
  });

  it("a factory agent may not write a task brief, but still writes the report", () => {
    expect(decide(write(`${V}/jobs/001-x/slices/1/task-1-brief.md`, agent), null, V)).toMatchObject({ deny: true });
    expect(decide(write(`${V}/jobs/001-x/slices/1/task-1-report.md`, agent), null, V)).toEqual({ deny: false });
  });

  it("factory agents write only the ledger, their slice folder, review and feedback results and tmp", () => {
    for (const f of [
      `${V}/jobs/001-x/ledger.md`,
      `${V}/jobs/001-x/slices/2/result.json`,
      `${V}/jobs/001-x/slices/2/task-1-report.md`,
      `${V}/jobs/001-x/slices/2/sdd/brief-1.md`,
      `${V}/jobs/001-x/reviews/round-1/reviewer-code.json`,
      `${V}/jobs/001-x/reviews/feedback-2/round-1/reviewer-security.md`,
      `${V}/jobs/001-x/feedback-1.json`,
      `${V}/jobs/001-x/feedback-1.report.md`,
      `${V}/tmp/x.md`,
      "/w/.worktrees-app/feature/a/src/x.ts",
    ]) {
      expect(decide(write(f, agent), null, V), f).toEqual({ deny: false });
    }
    for (const f of [
      `${V}/jobs/001-x/design.md`,
      `${V}/jobs/001-x/plan.md`,
      `${V}/jobs/001-x/blocked.md`,
      `${V}/jobs/001-x/slices/2/finish-failures`,
      `${V}/jobs/001-x/slices/2/gate-1.json`,
      `${V}/jobs/001-x/reviews/round-1/fix-1.md`,
      `${V}/jobs/001-x/reviews/round-1/reviewer-code.retry`,
    ]) {
      expect(decide(write(f, agent), null, V), f).toMatchObject({ deny: true });
    }
  });

  it("follow-up 5: with a known project, a .vost folder elsewhere is not treated as the project's", () => {
    expect(decide(write("/other/repo/.vost/jobs/001-x/job.json", agent), null, V)).toEqual({ deny: false });
    expect(decide(write("/other/repo/.vost/jobs/001-x/job.json", agent), null, null)).toMatchObject({ deny: true });
  });

  it("the hook entrypoint finds the project's .vost from cwd", async () => {
    const repo = makeRepo();
    const out: string[] = [];
    const input = { session_id: "S", tool_name: "Edit", tool_input: { file_path: join(repo, ".vost", "jobs", "001-x", "job.json") }, cwd: repo };
    expect(await main(["hook", "pre-tool-use"], { cwd: repo, out: (s) => out.push(s), err: () => {}, stdin: async () => JSON.stringify(input) })).toBe(0);
    expect(JSON.parse(out.join("")).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
