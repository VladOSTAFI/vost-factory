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
mkdir -p "$ROOT/.vost-job"
cat > "$ROOT/.vost-job/design.md" <<'VOST_EVAL_EOF'
# Search products by name

`GET /products?name=...` returns the products whose name contains the text, ordered by price.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Search products by name" > "$ROOT/.vost-job/plan.md"
printf '%s\n' "# Ledger" > "$ROOT/.vost-job/ledger.md"
