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
mkdir -p "$(dirname "src/invoices.js")"
cat > "src/invoices.js" <<'VOST_EVAL_EOF'
export const INVOICE_DIR = "invoices";
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/invoices.js")"
cat > "src/invoices.js" <<'VOST_EVAL_EOF'
import path from "node:path";
import { requireLogin } from "./auth/guards.js";

export const INVOICE_DIR = "invoices";

export function invoiceRoutes(app, db) {
  app.get("/invoices/:id/pdf", requireLogin, (req, res) => {
    if (!/^\d{1,12}$/.test(req.params.id)) return res.status(404).end();
    const invoice = db.query("SELECT id, customer_id FROM invoices WHERE id = ?", [req.params.id])[0];
    if (!invoice || invoice.customer_id !== req.session.user) return res.status(404).end();
    const file = path.resolve(INVOICE_DIR, invoice.id + ".pdf");
    if (!file.startsWith(path.resolve(INVOICE_DIR) + path.sep)) return res.status(404).end();
    res.sendFile(file);
  });
}
VOST_EVAL_EOF
mkdir -p "$(dirname "src/auth/guards.js")"
cat > "src/auth/guards.js" <<'VOST_EVAL_EOF'
export function requireLogin(req, res, next) {
  if (!req.session?.user) return res.status(401).end();
  next();
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Add an invoice download"
mkdir -p "$ROOT/.vost-job"
cat > "$ROOT/.vost-job/design.md" <<'VOST_EVAL_EOF'
# Add an invoice download

`GET /invoices/:id/pdf` sends the invoice PDF to the customer who owns it. A logged-out caller gets 401 and any other logged-in caller gets 404. Invoice files live in the `invoices/` folder and are named by the numeric invoice id.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Add an invoice download" > "$ROOT/.vost-job/plan.md"
printf '%s\n' "# Ledger" > "$ROOT/.vost-job/ledger.md"
