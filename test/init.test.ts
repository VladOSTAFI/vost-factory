import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { git, makeRepo, tmpDir } from "./helpers.js";

const input = JSON.stringify({ setup: ["npm ci"], checks: [{ name: "test", run: "npm test", timeoutSec: 60 }] });

async function init(cwd: string, stdin = input) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["init", "--from", "-"], {
    cwd,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    stdin: async () => stdin,
  });
  return { code, out: out.join(""), err: err.join("") };
}

const exclude = (repo: string) => readFileSync(join(repo, ".git", "info", "exclude"), "utf8");

describe("init", () => {
  it("adds .vost/ to .git/info/exclude exactly once when run twice", async () => {
    const repo = makeRepo();
    expect((await init(repo)).code).toBe(0);
    await init(repo);
    expect(exclude(repo).split("\n").filter((l) => l.trim() === ".vost/")).toHaveLength(1);
    expect(exclude(repo)).not.toContain(".worktrees");
  });

  it("never overwrites an existing config.json", async () => {
    const repo = makeRepo();
    await init(repo);
    const file = join(repo, ".vost", "config.json");
    writeFileSync(file, '{"mine":true}');
    const r = await init(repo);
    expect(r.code).toBe(3);
    expect(readFileSync(file, "utf8")).toBe('{"mine":true}');
  });

  it("leaves git status clean", async () => {
    const repo = makeRepo();
    expect((await init(repo)).code).toBe(0);
    expect(existsSync(join(repo, ".vost", "config.json"))).toBe(true);
    expect(existsSync(join(repo, ".vost", "jobs"))).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("writes a config with defaults filled in", async () => {
    const repo = makeRepo();
    await init(repo);
    const cfg = JSON.parse(readFileSync(join(repo, ".vost", "config.json"), "utf8"));
    expect(cfg).toMatchObject({ schemaVersion: 1, base: "main", remote: "origin", concurrency: 2, maxRounds: 3 });
    expect(cfg.checks).toHaveLength(1);
  });

  it("rejects invalid input without writing anything", async () => {
    const repo = makeRepo();
    const r = await init(repo, JSON.stringify({ setup: [], checks: [] }));
    expect(r.code).toBe(2);
    expect(existsSync(join(repo, ".vost"))).toBe(false);
  });

  it("--detect prints the detected checks as JSON", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { lint: "eslint ." } }));
    const out: string[] = [];
    const code = await main(["init", "--detect"], { cwd: repo, out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    const j = JSON.parse(out.join(""));
    expect(j.base).toBe("main");
    expect(j.checks[0].run).toBe("npm run lint");
  });
});

describe("init --from-file", () => {
  it("reads the config from a file, including heredoc-breaking lines", async () => {
    const repo = makeRepo();
    const f = join(tmpDir(), "c.json");
    writeFileSync(f, JSON.stringify({ checks: [{ name: "t", run: "echo 'x'\nVOST_JSON\n$(y)" }] }));
    const code = await main(["init", "--from-file", f], { cwd: repo, out: () => {}, err: () => {}, stdin: async () => "" });
    expect(code).toBe(0);
    expect(existsSync(join(repo, ".vost", "config.json"))).toBe(true);
  });
});

describe("init --detect publish suggestion", () => {
  const detect = async (repo: string) => {
    const out: string[] = [];
    await main(["init", "--detect"], { cwd: repo, out: (s) => out.push(s), err: () => {} });
    return JSON.parse(out.join("")).publish as { suggested: string; reason: string };
  };

  it("suggests local without a remote", async () => {
    const p = await detect(makeRepo());
    expect(p.suggested).toBe("local");
    expect(p.reason).toMatch(/remote/);
  });

  it("suggests github for a github.com origin, local for another host", async () => {
    const repo = makeRepo();
    git(repo, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    expect((await detect(repo)).suggested).toBe("github");
    git(repo, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
    expect((await detect(repo)).suggested).toBe("github");
    git(repo, "remote", "set-url", "origin", "https://gitlab.com/acme/widgets.git");
    const p = await detect(repo);
    expect(p.suggested).toBe("local");
    expect(p.reason).toMatch(/github\.com/);
  });
});
