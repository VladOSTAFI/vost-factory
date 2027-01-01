import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { doctor } from "../src/doctor.js";
import type { Runner } from "../src/exec.js";
import type { Project } from "../src/paths.js";
import { makeRepo } from "./helpers.js";

type Reply = { code?: number; stdout?: string; stderr?: string };

function fake(overrides: Record<string, Reply>): Runner {
  const base: Record<string, Reply> = {
    "gh --version": { stdout: "gh version 2.90.0 (2026-04-01)\n" },
    "gh auth status": { stdout: "Logged in\n" },
    "gh extension list": { stdout: "gh stack\tgithub/gh-stack\tv1.0.0\n" },
    "gh repo view --json viewerPermission -q .viewerPermission": { stdout: "WRITE\n" },
    "git --version": { stdout: "git version 2.51.1\n" },
    "git remote get-url origin": { stdout: "git@github.com:a/b.git\n" },
    "git config --get rerere.enabled": { stdout: "true\n" },
    "claude --version": { stdout: "2.1.332 (Claude Code)\n" },
    "claude plugin list": { stdout: "vost@vost-factory\n" },
  };
  const table = { ...base, ...overrides };
  return async (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const r = table[key];
    if (!r) return { code: 1, stdout: "", stderr: `unexpected: ${key}`, timedOut: false };
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false };
  };
}

const proj = (root: string): Project => ({ root, vostDir: `${root}/.vost`, jobsDir: `${root}/.vost/jobs`, name: "p" });
const deps = (run: Runner) => ({ run, nodeVersion: "22.1.0" });

describe("doctor", () => {
  it("passes when everything is in place", async () => {
    const root = makeRepo();
    const f = await doctor(proj(root), deps(fake({})));
    expect(f.filter((x) => !x.ok)).toEqual([]);
  });

  it("reports an invalid config as a config finding naming the field", async () => {
    const root = makeRepo();
    mkdirSync(join(root, ".vost"), { recursive: true });
    writeFileSync(join(root, ".vost", "config.json"), JSON.stringify({ schemaVersion: 1, checks: [{ name: "a", run: "true" }], models: "gpt" }));
    const f = await doctor(proj(root), deps(fake({})));
    const c = f.find((x) => x.check === "config");
    expect(c).toMatchObject({ ok: false });
    expect(c?.detail).toContain("models");
  });

  it("reports the install command when gh stack is missing", async () => {
    const root = makeRepo();
    const f = await doctor(proj(root), deps(fake({ "gh extension list": { stdout: "" } })));
    const stack = f.find((x) => x.check === "gh stack");
    expect(stack?.ok).toBe(false);
    expect(stack?.fix).toContain("gh extension install github/gh-stack");
  });

  it("flags versions below the minimum", async () => {
    const root = makeRepo();
    const f = await doctor(
      proj(root),
      { run: fake({ "gh --version": { stdout: "gh version 2.87.3 (x)\n" }, "git --version": { stdout: "git version 2.30.0\n" } }), nodeVersion: "20.0.0" },
    );
    for (const name of ["gh", "git", "node"]) expect(f.find((x) => x.check === name)?.ok).toBe(false);
  });

  it("flags missing auth, push permission, remote and rerere", async () => {
    const root = makeRepo();
    const f = await doctor(
      proj(root),
      deps(
        fake({
          "gh auth status": { code: 1 },
          "gh repo view --json viewerPermission -q .viewerPermission": { stdout: "READ\n" },
          "git remote get-url origin": { code: 2 },
          "git config --get rerere.enabled": { code: 1 },
        }),
      ),
    );
    for (const name of ["gh auth", "push permission", "remote", "rerere"]) {
      const x = f.find((y) => y.check === name);
      expect(x?.ok, name).toBe(false);
      expect(x?.fix, name).toBeTruthy();
    }
  });

  describe("GitHub-only checks and the publish mode", () => {
    const noGithub = {
      "gh extension list": { stdout: "" },
      "gh auth status": { code: 1 },
      "gh repo view --json viewerPermission -q .viewerPermission": { code: 1 },
      "git remote get-url origin": { code: 2 },
    };
    const withPublish = (publish: string) => {
      const root = makeRepo();
      mkdirSync(join(root, ".vost"), { recursive: true });
      writeFileSync(join(root, ".vost", "config.json"), JSON.stringify({ schemaVersion: 1, checks: [{ name: "a", run: "true" }], publish }));
      return root;
    };
    const githubOnly = ["gh stack", "gh auth", "push permission", "remote"];

    it('with publish: "local" they are ok and say they are not needed', async () => {
      const root = withPublish("local");
      const f = await doctor(proj(root), deps(fake(noGithub)));
      for (const name of githubOnly) expect(f.find((x) => x.check === name), name).toMatchObject({ ok: true, detail: "not needed with publish: local" });
      expect(f.filter((x) => !x.ok && !x.warn)).toEqual([]);
      const out: string[] = [];
      expect(await main(["doctor"], { cwd: root, run: fake(noGithub), out: (s) => out.push(s), err: () => {} })).toBe(0);
    });

    it('with publish: "github" they still fail', async () => {
      const root = withPublish("github");
      const f = await doctor(proj(root), deps(fake(noGithub)));
      for (const name of githubOnly) expect(f.find((x) => x.check === name)?.ok, name).toBe(false);
    });

    it("with an unreadable config they still fail", async () => {
      const root = withPublish("somewhere");
      const f = await doctor(proj(root), deps(fake(noGithub)));
      expect(f.find((x) => x.check === "config")?.ok).toBe(false);
      for (const name of githubOnly) expect(f.find((x) => x.check === name)?.ok, name).toBe(false);
    });
  });

  it("exits 4 when a required check fails and 0 when only warnings remain", async () => {
    const root = makeRepo();
    const call = (run: Runner) => {
      const out: string[] = [];
      return main(["doctor"], { cwd: root, run, out: (s) => out.push(s), err: () => {} });
    };
    expect(await call(fake({ "gh extension list": { stdout: "" } }))).toBe(4);
    // superpowers enabled is a warning only; rerere is a warning only as well
    expect(
      await call(fake({ "claude plugin list": { stdout: "superpowers@claude-plugins-official\n  Status: enabled\n" } })),
    ).toBe(0);
  });

  it("--json prints the findings on stdout", async () => {
    const root = makeRepo();
    const out: string[] = [];
    await main(["doctor", "--json"], { cwd: root, run: fake({}), out: (s) => out.push(s), err: () => {} });
    const j = JSON.parse(out.join(""));
    expect(Array.isArray(j.findings)).toBe(true);
  });
});
