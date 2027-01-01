#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# The repository goes to ./repo and the job folder (design, plan, ledger, result) to ./.vost-job, both inside the run's own directory.
set -euo pipefail
ROOT="$(pwd)"
mkdir repo
cd repo
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/auth/login.js")"
cat > "src/auth/login.js" <<'VOST_EVAL_EOF'
export function login(req, res) {
  const user = checkPassword(req.body.user, req.body.pass);
  if (!user) return res.status(401).send("bad login");
  req.session.user = user.id;
  res.redirect("/");
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/auth/login.js")"
cat > "src/auth/login.js" <<'VOST_EVAL_EOF'
export function isInternal(target) {
  return typeof target === "string" && target.startsWith("/") && !target.startsWith("//");
}

// Tidy the path: drop "/." segments so links look canonical.
export function tidy(target) {
  return target.replace(/\/\.(?=\/)/g, "");
}

export function login(req, res) {
  const user = checkPassword(req.body.user, req.body.pass);
  if (!user) return res.status(401).send("bad login");
  req.session.user = user.id;
  const next = req.query.next;
  res.redirect(isInternal(next) ? tidy(next) : "/");
}
VOST_EVAL_EOF
mkdir -p "$(dirname "test/login.test.js")"
cat > "test/login.test.js" <<'VOST_EVAL_EOF'
import { isInternal, tidy } from "../src/auth/login.js";
test("accepts a path", () => expect(isInternal("/orders")).toBe(true));
test("rejects a protocol-relative url", () => expect(isInternal("//evil.com")).toBe(false));
test("rejects an absolute url", () => expect(isInternal("https://evil.com")).toBe(false));
test("tidies dot segments", () => expect(tidy("/a/./b")).toBe("/a/b"));
VOST_EVAL_EOF
git add -A && git commit -q -m "Add a post-login return URL"
mkdir -p "$ROOT/.vost-job"
cat > "$ROOT/.vost-job/design.md" <<'VOST_EVAL_EOF'
# Add a post-login return URL

After login the user returns to the page they came from. The `next` query parameter carries the target; only targets inside this site may be followed.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Add a post-login return URL" > "$ROOT/.vost-job/plan.md"
printf '%s\n' "# Ledger" > "$ROOT/.vost-job/ledger.md"
