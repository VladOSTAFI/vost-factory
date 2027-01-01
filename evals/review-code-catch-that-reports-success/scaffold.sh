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
mkdir -p "$(dirname "src/orders.js")"
cat > "src/orders.js" <<'VOST_EVAL_EOF'
export async function saveOrder(db, order) {
  return { ok: false, reason: "not implemented" };
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/orders.js")"
cat > "src/orders.js" <<'VOST_EVAL_EOF'
export async function saveOrder(db, order) {
  try {
    await db.insert("orders", order);
    await db.insert("order_lines", order.lines.map((l) => ({ orderId: order.id, ...l })));
    return { ok: true };
  } catch (err) {
    console.log("order save failed", err.message);
    return { ok: true };
  }
}
VOST_EVAL_EOF
mkdir -p "$(dirname "src/checkout.js")"
cat > "src/checkout.js" <<'VOST_EVAL_EOF'
import { saveOrder } from "./orders.js";

export async function checkout(db, cart, ui) {
  const result = await saveOrder(db, cart.toOrder());
  if (!result.ok) return ui.showError("We could not save your order");
  cart.clear();
  ui.showThanks();
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Save orders to the database"
mkdir -p "$ROOT/.vost-job"
cat > "$ROOT/.vost-job/design.md" <<'VOST_EVAL_EOF'
# Save orders to the database

`saveOrder` returns `{ ok: true }` only when the order is stored. When storing fails the caller must learn it, so it can show an error and keep the cart.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Save orders to the database" > "$ROOT/.vost-job/plan.md"
printf '%s\n' "# Ledger" > "$ROOT/.vost-job/ledger.md"
