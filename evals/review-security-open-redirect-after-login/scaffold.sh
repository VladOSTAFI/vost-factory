#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-security-open-redirect-after-login, outside the worktree.
set -euo pipefail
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
  return typeof target === "string" && target.startsWith("/") && !target.startsWith("//") && !target.includes("\\");
}

export function login(req, res) {
  const user = checkPassword(req.body.user, req.body.pass);
  if (!user) return res.status(401).send("bad login");
  req.session.user = user.id;
  const next = req.query.next;
  res.redirect(isInternal(next) ? next : "/");
}
VOST_EVAL_EOF
mkdir -p "$(dirname "test/login.test.js")"
cat > "test/login.test.js" <<'VOST_EVAL_EOF'
import { isInternal } from "../src/auth/login.js";
test("accepts a path", () => expect(isInternal("/orders")).toBe(true));
test("rejects a protocol-relative url", () => expect(isInternal("//evil.com")).toBe(false));
test("rejects an absolute url", () => expect(isInternal("https://evil.com")).toBe(false));
VOST_EVAL_EOF
git add -A && git commit -q -m "Add a post-login return URL"
mkdir -p /tmp/vost-review-evals/review-security-open-redirect-after-login
cat > /tmp/vost-review-evals/review-security-open-redirect-after-login/design.md <<'VOST_EVAL_EOF'
# Add a post-login return URL

After login the user returns to the page they came from. The `next` query parameter carries the target; only targets inside this site may be followed.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Add a post-login return URL" > /tmp/vost-review-evals/review-security-open-redirect-after-login/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-security-open-redirect-after-login/ledger.md
rm -f /tmp/vost-review-evals/review-security-open-redirect-after-login/security.json /tmp/vost-review-evals/review-security-open-redirect-after-login/security.md
