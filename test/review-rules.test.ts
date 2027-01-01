import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { startReview } from "../src/commands/review-start.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { gate } from "../src/gate.js";
import { updateJob } from "../src/job/store.js";
import { BUILTIN_RULES, chooseReviewers, matchRules, stackDiff, unquoteGitPath, type DiffFacts } from "../src/reviewRules.js";
import { reviewsDir, selectReviewers } from "../src/reviews.js";
import { prepareSlice, worktreePath } from "../src/worktrees.js";
import { baseConfig, cleanupAfterEach, makeProject } from "./factory.js";
import { git } from "./helpers.js";

cleanupAfterEach();

const facts = (path: string, ...added: string[]): DiffFacts => ({ files: [{ path, added }] });

/** One slice with one commit that writes `files`, gated, ready for review-start. */
async function built(files: Record<string, string>, surfaces: ("security" | "ui")[] = [], config: Record<string, unknown> = baseConfig()) {
  const t = await makeProject(config, 1);
  await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => ({ ...s, surfaces })) }));
  await prepareSlice(t.project, await t.reload(), 1);
  const dir = worktreePath(t.project, (await t.reload()).slices[0]!);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("pass");
  return t;
}

const reviewersOf = async (t: Awaited<ReturnType<typeof built>>) => {
  const job = await t.reload();
  const { config } = await loadConfig(t.project);
  return chooseReviewers(job, await stackDiff(t.project, job), config);
};

describe("built-in rules", () => {
  const security: [string, string, string, string[]][] = [
    ["path auth", "src/auth/callback.ts", "path auth", []],
    ["path login", "web/login.ts", "path login", []],
    ["path session", "src/session/store.ts", "path session", []],
    ["path permission", "src/permissions.ts", "path permission", []],
    ["path acl", "src/acl/rules.ts", "path acl", []],
    ["path middleware", "src/middleware.ts", "path middleware", []],
    ["path *.sql", "db/schema.sql", "path *.sql", []],
    ["path migrations/", "db/migrations/001.ts", "path migrations/", []],
    ["path .env*", ".env.production", "path .env*", []],
    ["path secrets", "config/secrets.yml", "path secrets", []],
    ["redirect(", "a.ts", "redirect(", ["return redirect(url)"]],
    ["res.redirect", "a.ts", "res.redirect", ["res.redirect(req.query.next)"]],
    ["location.href", "a.ts", "location.href", ["location.href = x"]],
    ["window.location", "a.ts", "window.location", ["window.location.assign(x)"]],
    ["new URL( with a request value", "a.ts", "new URL( with a request value", ["new URL(req.query.u)"]],
    ["postMessage", "a.ts", "postMessage", ["win.postMessage(m, '*')"]],
    ['addEventListener("message"', "a.ts", 'addEventListener("message"', ['window.addEventListener("message", h)']],
    ["document.cookie", "a.ts", "document.cookie", ["document.cookie = 'a=1'"]],
    ["Set-Cookie", "a.ts", "Set-Cookie", ["res.setHeader('Set-Cookie', c)"]],
    ["cookie", "a.ts", "cookie", ["const cookie = read()"]],
    ["jwt", "a.ts", "jwt", ["const t = jwt.sign(p)"]],
    ["bcrypt", "a.ts", "bcrypt", ["await bcrypt.hash(pw)"]],
    ["crypto", "a.ts", "crypto", ["crypto.randomBytes(8)"]],
    ["SQL in a string", "a.ts", "SQL in a string", ['db.query("SELECT id FROM users WHERE a = " + x)']],
    ["SQL in a string", "a.ts", "SQL in a string", ["q = `delete from users`"]],
    ["exec(/spawn(", "a.ts", "exec(/spawn(", ["spawn(cmd, args)"]],
    ["path.join( with req.", "a.ts", "path.join( with req.", ["path.join(root, req.params.f)"]],
    ["readFile( with a request value", "a.ts", "readFile( with a request value", ["readFile(request.file)"]],
    ["dangerouslySetInnerHTML", "a.tsx", "dangerouslySetInnerHTML", ["<div dangerouslySetInnerHTML={x} />"]],
    ["innerHTML", "a.ts", "innerHTML", ["el.innerHTML = x"]],
    ["eval(", "a.ts", "eval(", ["eval(code)"]],
    ["secret-like token", "a.ts", "secret-like token", ['const apiKey = "abcd1234efgh5678ijkl"']],
    ["secret-like token", "a.ts", "secret-like token", ["k = AKIAABCDEFGHIJKLMNOP"]],
  ];
  it.each(security)("security: %s", (name, path, rule, lines) => {
    expect(matchRules(facts(path, ...lines), BUILTIN_RULES.security)).toContain(`diff: ${rule} in ${path}`);
    expect(name).toBeTruthy();
  });

  it("every built-in security rule has a case above", () => {
    expect(new Set(security.map((c) => c[2]))).toEqual(new Set(BUILTIN_RULES.security.map((r) => r.name)));
  });

  const ui = ["a.tsx", "a.jsx", "a.vue", "a.svelte", "a.css", "a.scss", "a.html", "app/templates/x.txt", "src/components/x.ts"];
  it.each(ui)("ui: %s", (path) => {
    expect(matchRules(facts(path), BUILTIN_RULES.ui)).toHaveLength(1);
  });
  it("every built-in ui rule has a case above", () => {
    expect(BUILTIN_RULES.ui).toHaveLength(ui.length);
  });

  it("does not select on unrelated changes", () => {
    expect(matchRules(facts("src/server/db.ts", "const x = 1"), [...BUILTIN_RULES.security, ...BUILTIN_RULES.ui])).toEqual([]);
  });
});

describe("matchRules", () => {
  it("with paths and a pattern, the line must be in a matching file", () => {
    const rule = { name: "r", paths: ["src/a/**"], pattern: "foo" };
    const diff: DiffFacts = { files: [{ path: "src/a/x.ts", added: ["foo"] }, { path: "src/b/y.ts", added: ["foo"] }, { path: "src/a/z.ts", added: ["bar"] }] };
    expect(matchRules(diff, [rule])).toEqual(["diff: r in src/a/x.ts"]);
  });

  it("matches per added line and handles a 50 000-character line in under a second", () => {
    const long = "x".repeat(50_000);
    const diff = facts("a.ts", long, `${"SELECT ".repeat(7000)}`, `${"readFile(".repeat(5500)}`, `${"(".repeat(50_000)}`);
    const start = Date.now();
    matchRules(diff, [...BUILTIN_RULES.security, ...BUILTIN_RULES.ui]);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("a keyword deep in a 20 000-character line is found", () => {
    const l = `${"x".repeat(15_000)} res.redirect(next)${"y".repeat(5000)}`;
    expect(matchRules(facts("a.ts", l), BUILTIN_RULES.security)).toContain("diff: res.redirect in a.ts");
  });

  it("an invalid regular expression in the config fails validation", () => {
    expect(() => parseConfig(baseConfig({ reviewRules: { ui: [{ name: "bad", pattern: "(" }] } }))).toThrow(/pattern/);
  });
});

describe("review-start chooses the reviewers", () => {
  it("a 3-line redirect change with no plan mark selects reviewer-security and records the reason", async () => {
    const t = await built({ "src/routes/next.ts": "a\nres.redirect(req.query.next)\nb\n" });
    const job = await startReview(t.project, await t.reload());
    expect(job.state).toBe("reviewing");
    expect(job.reviewers!.map((r) => r.name)).toEqual(["reviewer-code", "reviewer-security"]);
    const security = job.reviewers!.find((r) => r.name === "reviewer-security")!;
    expect(security.reasons.join("\n")).toContain("res.redirect");
    expect(security.reasons).toContain("diff: res.redirect in src/routes/next.ts");
    expect(job.reviewers![0]).toEqual({ name: "reviewer-code", reasons: ["always"], carried: false, incremental: null });
    expect(selectReviewers(job)).toEqual(["reviewer-code", "reviewer-security"]);
    const ledger = readFileSync(join(t.project.jobsDir, t.job.id, "ledger.md"), "utf8");
    expect(ledger).toContain("## Review round 1: reviewers");
    expect(ledger).toContain("- reviewer-security: diff: redirect( in src/routes/next.ts");
  });

  it("a backend-only change selects no reviewer-ui, but a plan ui mark still does", async () => {
    const plain = await built({ "src/server/db.ts": "export const x = 1;\n" });
    expect((await reviewersOf(plain)).map((r) => r.name)).toEqual(["reviewer-code"]);
    const marked = await built({ "src/server/db.ts": "export const x = 1;\n" }, ["ui"]);
    const chosen = await reviewersOf(marked);
    expect(chosen.map((r) => r.name)).toEqual(["reviewer-code", "reviewer-ui"]);
    expect(chosen[1]!.reasons).toEqual(["plan marks ui on slice 1"]);
  });

  it("a plan mark and a diff match are joined in one reason list", async () => {
    const t = await built({ "src/auth/a.ts": "x\n" }, ["security"]);
    expect((await reviewersOf(t)).find((r) => r.name === "reviewer-security")!.reasons).toEqual(["plan marks security on slice 1", "diff: path auth in src/auth/a.ts"]);
  });

  it("a config rule adds reviewer-ui for a .twig change", async () => {
    const t = await built({ "views/page.twig": "<p>hi</p>\n" }, [], baseConfig({ reviewRules: { ui: [{ name: "twig", paths: ["**/*.twig"] }] } }));
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.find((r) => r.name === "reviewer-ui")!.reasons).toEqual(["diff: twig in views/page.twig"]);
  });

  it("a job from 1.2.0 (reviewers null) keeps the plan-only selection", async () => {
    const t = await built({ "src/routes/next.ts": "res.redirect(req.query.next)\n" }, ["ui"]);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "reviewing" }));
    const job = await t.reload();
    expect(job.reviewers).toBeNull();
    expect(selectReviewers(job)).toEqual(["reviewer-code", "reviewer-ui"]);
  });
});

describe("the reviewer set never shrinks within a review cycle", () => {
  const important = JSON.stringify({ verdict: "changes", findings: [{ slice: 1, severity: "important", file: "src/routes/next.ts", text: "open redirect" }] });
  const pass = JSON.stringify({ verdict: "pass", findings: [] });

  /** Round 1 selected code + security from a redirect; results written; then a fix that removes the redirect lines, gated. */
  async function fixedRedirect(config: Record<string, unknown> = baseConfig(), securityResult = important) {
    const t = await built({ "src/routes/next.ts": "a\nres.redirect(req.query.next)\nb\n" }, [], config);
    const first = await startReview(t.project, await t.reload());
    expect(first.reviewers!.map((r) => r.name)).toEqual(["reviewer-code", "reviewer-security"]);
    const dir = reviewsDir(t.project, first, 1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reviewer-code.json"), pass);
    writeFileSync(join(dir, "reviewer-security.json"), securityResult);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, state: "building", round: 1, pendingFixes: [] }));
    const wt = worktreePath(t.project, (await t.reload()).slices[0]!);
    writeFileSync(join(wt, "src/routes/next.ts"), "a\nsendTo(safe(req.query.next))\nb\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix");
    expect((await gate(t.project, await t.reload(), 1)).verdict).toBe("pass");
    expect((await reviewersOf(t)).map((r) => r.name)).toEqual(["reviewer-code"]);
    return t;
  }

  it("round 2 keeps reviewer-security after the fix removed the lines that selected it", async () => {
    const t = await fixedRedirect();
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.map((r) => r.name)).toEqual(["reviewer-code", "reviewer-security"]);
    expect(job.reviewers!.find((r) => r.name === "reviewer-security")).toMatchObject({ reasons: ["kept from round 1"], carried: false, incremental: null });
    expect(readFileSync(join(t.project.jobsDir, t.job.id, "ledger.md"), "utf8")).toContain("- reviewer-security: kept from round 1");
  });

  it("with incrementalReview on, a kept reviewer with no findings whose rules the fix does not touch is carried", async () => {
    const t = await fixedRedirect(baseConfig({ incrementalReview: true }), pass);
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.find((r) => r.name === "reviewer-security")).toMatchObject({ carried: true });
    expect(job.reviewers!.find((r) => r.name === "reviewer-security")!.reasons[0]).toBe("kept from round 1");
  });

  it("with incrementalReview on, a kept reviewer with an important finding reruns", async () => {
    const t = await fixedRedirect(baseConfig({ incrementalReview: true }));
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.find((r) => r.name === "reviewer-security")).toMatchObject({ carried: false });
    expect(job.reviewers!.find((r) => r.name === "reviewer-security")!.incremental).not.toBeNull();
  });

  it("round 1 after feedback starts fresh from the selection", async () => {
    const t = await fixedRedirect();
    await updateJob(t.project, t.job.id, (j) => ({ ...j, feedbackCycle: 1, round: 0 }));
    const job = await startReview(t.project, await t.reload());
    expect(job.reviewers!.map((r) => r.name)).toEqual(["reviewer-code"]);
  });
});

describe("changed paths without added lines", () => {
  const factsAndReviewers = async (setup: (dir: string) => void, base: Record<string, string>) => {
    const t = await makeProject(baseConfig(), 1);
    await prepareSlice(t.project, await t.reload(), 1);
    const dir = worktreePath(t.project, (await t.reload()).slices[0]!);
    const write = (files: Record<string, string>) => {
      for (const [f, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), body);
      }
    };
    write(base);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    const parent = git(dir, "rev-parse", "HEAD");
    await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => ({ ...s, parentCommit: parent })) }));
    setup(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "change");
    const head = git(dir, "rev-parse", "HEAD");
    const job = await updateJob(t.project, t.job.id, (j) => ({ ...j, slices: j.slices.map((s) => ({ ...s, headCommit: head })) }));
    const { config } = await loadConfig(t.project);
    const facts = await stackDiff(t.project, job);
    return { facts, names: chooseReviewers(job, facts, config).map((r) => r.name) };
  };
  const diffOf = async (setup: (dir: string) => void, base: Record<string, string>) => (await factsAndReviewers(setup, base)).names;

  it("deleting src/auth/guard.ts selects reviewer-security", async () => {
    expect(await diffOf((d) => git(d, "rm", "-q", "src/auth/guard.ts"), { "src/auth/guard.ts": "x\n" })).toContain("reviewer-security");
  });
  it("renaming src/middleware/x.ts away selects reviewer-security (old path)", async () => {
    expect(await diffOf((d) => { mkdirSync(join(d, "src/lib"), { recursive: true }); git(d, "mv", "src/middleware/x.ts", "src/lib/x.ts"); }, { "src/middleware/x.ts": "x\n" })).toContain("reviewer-security");
  });
  it("git-quoted paths (a double quote, a tab) are unquoted: a deleted src/auth/we\"ird.ts and an edited src/auth/tab\tname.ts", async () => {
    const { facts, names } = await factsAndReviewers(
      (d) => {
        git(d, "rm", "-q", 'src/auth/we"ird.ts');
        writeFileSync(join(d, "src/auth/tab\tname.ts"), "one\ntwo\n");
      },
      { 'src/auth/we"ird.ts': "x\n", "src/auth/tab\tname.ts": "one\n" },
    );
    expect(facts.files.map((f) => f.path).sort()).toEqual(['src/auth/tab\tname.ts', 'src/auth/we"ird.ts']);
    expect(facts.files.find((f) => f.path === "src/auth/tab\tname.ts")!.added).toEqual(["two"]);
    expect(names).toContain("reviewer-security");
  });
  it("a binary .png under components/ selects reviewer-ui", async () => {
    expect(await diffOf((d) => writeFileSync(join(d, "src/components/a.png"), Buffer.from([0, 1, 2, 0, 255])), { "src/components/.keep": "" })).toContain("reviewer-ui");
  });
});

describe("the fast path exit", () => {
  const fast = async (files: Record<string, string>, config = baseConfig({ fastPath: true })) => {
    const t = await built(files, [], config);
    await updateJob(t.project, t.job.id, (j) => ({ ...j, fast: true }));
    return t;
  };
  const all = ["reviewer-code", "reviewer-security", "reviewer-ui"];

  it("a redirect diff records fastPathExit and selects all three reviewers", async () => {
    const t = await fast({ "src/a.ts": "res.redirect(req.query.next)\n" });
    const job = await startReview(t.project, await t.reload());
    expect(job.fastPathExit?.reason).toMatch(/security rule/);
    expect(job.reviewers!.map((r) => r.name)).toEqual(all);
    expect(job.reviewers!.every((r) => r.reasons[0]!.includes("fast path"))).toBe(true);
  });

  it("a 301-line diff does the same", async () => {
    const t = await fast({ "src/big.txt": "x\n".repeat(301) });
    const job = await startReview(t.project, await t.reload());
    expect(job.fastPathExit?.reason).toMatch(/301 lines.*300/);
    expect(job.reviewers!.map((r) => r.name)).toEqual(all);
  });

  it("a config security rule also exits", async () => {
    const t = await fast({ "src/pay.ts": "x\n" }, baseConfig({ fastPath: true, reviewRules: { security: [{ name: "pay", paths: ["**/pay*"] }] } }));
    expect((await startReview(t.project, await t.reload())).fastPathExit).not.toBeNull();
  });

  it("a 10-line non-security diff keeps the normal selection and no exit", async () => {
    const t = await fast({ "src/small.txt": "x\n".repeat(10) });
    const job = await startReview(t.project, await t.reload());
    expect(job.fastPathExit).toBeNull();
    expect(job.reviewers!.map((r) => r.name)).toEqual(["reviewer-code"]);
  });

  it("a job that is not fast never exits", async () => {
    const t = await built({ "src/big.txt": "x\n".repeat(301) });
    expect((await startReview(t.project, await t.reload())).fastPathExit).toBeNull();
  });
});

describe("unquoteGitPath", () => {
  it("leaves an unquoted path alone", () => {
    expect(unquoteGitPath("src/a b.ts")).toBe("src/a b.ts");
  });
  it("decodes the C escapes", () => {
    expect(unquoteGitPath('"a/we\\"ird.ts"')).toBe('a/we"ird.ts');
    expect(unquoteGitPath('"b/src/a\\tb.ts"')).toBe("b/src/a\tb.ts");
    expect(unquoteGitPath('"x\\\\y\\n\\r\\a\\b\\f\\v"')).toBe("x\\y\n\r\x07\b\f\v");
  });
  it("decodes octal escapes as UTF-8 bytes", () => {
    expect(unquoteGitPath('"caf\\303\\251.ts"')).toBe("café.ts");
    expect(unquoteGitPath('"\\342\\202\\254"')).toBe("\u20ac");
  });
});
