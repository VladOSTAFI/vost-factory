#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-security-sql-built-from-input, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/products.js")"
cat > "src/products.js" <<'VOST_EVAL_EOF'
export function productRoutes(app, db) {
  app.get("/products/:id", (req, res) => res.json(db.query("SELECT * FROM products WHERE id = ?", [req.params.id])));
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/products.js")"
cat > "src/products.js" <<'VOST_EVAL_EOF'
export function productRoutes(app, db) {
  app.get("/products/:id", (req, res) => res.json(db.query("SELECT * FROM products WHERE id = ?", [req.params.id])));
  app.get("/products", (req, res) => {
    const name = String(req.query.name ?? "");
    const rows = db.query("SELECT id, name, price FROM products WHERE name LIKE '%" + name + "%' ORDER BY price");
    res.json(rows);
  });
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Search products by name"
mkdir -p /tmp/vost-review-evals/review-security-sql-built-from-input
cat > /tmp/vost-review-evals/review-security-sql-built-from-input/design.md <<'VOST_EVAL_EOF'
# Search products by name

`GET /products?name=...` returns the products whose name contains the text, ordered by price.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Search products by name" > /tmp/vost-review-evals/review-security-sql-built-from-input/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-security-sql-built-from-input/ledger.md
rm -f /tmp/vost-review-evals/review-security-sql-built-from-input/security.json /tmp/vost-review-evals/review-security-sql-built-from-input/security.md
