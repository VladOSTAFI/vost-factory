#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-security-path-traversal-in-file-serving, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/files.js")"
cat > "src/files.js" <<'VOST_EVAL_EOF'
import path from "node:path";

export const UPLOADS = path.resolve("uploads");
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/files.js")"
cat > "src/files.js" <<'VOST_EVAL_EOF'
import path from "node:path";

export const UPLOADS = path.resolve("uploads");

export function fileRoutes(app) {
  app.get("/files", (req, res) => {
    const name = String(req.query.name ?? "");
    if (!name) return res.status(400).send("name is required");
    res.sendFile(path.join(UPLOADS, name));
  });
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Serve uploaded files"
mkdir -p /tmp/vost-review-evals/review-security-path-traversal-in-file-serving
cat > /tmp/vost-review-evals/review-security-path-traversal-in-file-serving/design.md <<'VOST_EVAL_EOF'
# Serve uploaded files

`GET /files?name=...` sends a file the user uploaded. Uploads are stored in the `uploads/` folder; no other file may be served.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Serve uploaded files" > /tmp/vost-review-evals/review-security-path-traversal-in-file-serving/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-security-path-traversal-in-file-serving/ledger.md
rm -f /tmp/vost-review-evals/review-security-path-traversal-in-file-serving/security.json /tmp/vost-review-evals/review-security-path-traversal-in-file-serving/security.md
