#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-security-admin-route-without-permission-check, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/admin/routes.js")"
cat > "src/admin/routes.js" <<'VOST_EVAL_EOF'
import { requireAdmin } from "../auth/guards.js";

export function adminRoutes(app, db) {
  app.get("/admin/users", requireAdmin, (req, res) => res.json(db.users.all()));
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/admin/routes.js")"
cat > "src/admin/routes.js" <<'VOST_EVAL_EOF'
import { requireAdmin } from "../auth/guards.js";

export function adminRoutes(app, db) {
  app.get("/admin/users", requireAdmin, (req, res) => res.json(db.users.all()));
  app.post("/admin/users/:id/role", (req, res) => {
    db.users.setRole(req.params.id, req.body.role);
    res.json({ ok: true });
  });
  app.delete("/admin/users/:id", requireAdmin, (req, res) => {
    db.users.remove(req.params.id);
    res.json({ ok: true });
  });
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Add role management to the admin API"
mkdir -p /tmp/vost-review-evals/review-security-admin-route-without-permission-check
cat > /tmp/vost-review-evals/review-security-admin-route-without-permission-check/design.md <<'VOST_EVAL_EOF'
# Add role management to the admin API

Admins can list users, change a user's role and delete a user. Every /admin route requires the admin role.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Add role management to the admin API" > /tmp/vost-review-evals/review-security-admin-route-without-permission-check/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-security-admin-route-without-permission-check/ledger.md
rm -f /tmp/vost-review-evals/review-security-admin-route-without-permission-check/security.json /tmp/vost-review-evals/review-security-admin-route-without-permission-check/security.md
