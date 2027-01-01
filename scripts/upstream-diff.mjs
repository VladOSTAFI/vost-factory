#!/usr/bin/env node
// Shows what changed upstream in superpowers' skills between the commit pinned in UPSTREAM.json
// and <commit> (a commit, tag or branch): the ported skills, and the upstream skills whose text was
// condensed into agent definitions ("agents" in UPSTREAM.json). It only prints a diff: it never applies anything.
//
// Usage: node scripts/upstream-diff.mjs <commit> [--repo <path or url>]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const repoAt = args.indexOf("--repo");
const repoArg = repoAt >= 0 ? args.splice(repoAt, 2)[1] : undefined;
const target = args[0];
if (!target || args.length !== 1 || (repoAt >= 0 && !repoArg)) {
  console.error("usage: node scripts/upstream-diff.mjs <commit> [--repo <path or url>]");
  process.exit(2);
}

const upstream = JSON.parse(readFileSync(new URL("../UPSTREAM.json", import.meta.url), "utf8"));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

const tmp = mkdtempSync(join(tmpdir(), "vost-upstream-"));
try {
  git(tmp, "init", "-q");
  const from = repoArg ?? upstream.repository;
  git(tmp, "fetch", "-q", "--no-tags", from, upstream.commit);
  git(tmp, "fetch", "-q", "--no-tags", from, target);
  const to = git(tmp, "rev-parse", "FETCH_HEAD").trim();
  const paths = [...Object.keys(upstream.skills), ...Object.keys(upstream.agents ?? {})].map((s) => `skills/${s}`);
  const diff = git(tmp, "diff", "--no-color", upstream.commit, to, "--", ...paths);
  process.stdout.write(diff === "" ? `No upstream changes in the ported skills since ${upstream.commit.slice(0, 7)}.\n` : diff);
} catch (e) {
  console.error(`upstream-diff failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
