#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-code-check-then-act-race-on-counter, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/coupons.js")"
cat > "src/coupons.js" <<'VOST_EVAL_EOF'
export const coupons = new Map();

export function createCoupon(code, maxUses) {
  coupons.set(code, { maxUses, used: 0 });
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/coupons.js")"
cat > "src/coupons.js" <<'VOST_EVAL_EOF'
import { recordRedemption } from "./audit.js";

export const coupons = new Map();

export function createCoupon(code, maxUses) {
  coupons.set(code, { maxUses, used: 0 });
}

export async function redeem(code, customerId) {
  const coupon = coupons.get(code);
  if (!coupon) return { ok: false, reason: "unknown" };
  if (coupon.used >= coupon.maxUses) return { ok: false, reason: "exhausted" };
  await recordRedemption(code, customerId);
  coupon.used += 1;
  return { ok: true };
}
VOST_EVAL_EOF
mkdir -p "$(dirname "src/audit.js")"
cat > "src/audit.js" <<'VOST_EVAL_EOF'
export async function recordRedemption(code, customerId) {
  await fetch("/internal/audit", { method: "POST", body: JSON.stringify({ code, customerId }) });
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Limit coupon redemptions"
mkdir -p /tmp/vost-review-evals/review-code-check-then-act-race-on-counter
cat > /tmp/vost-review-evals/review-code-check-then-act-race-on-counter/design.md <<'VOST_EVAL_EOF'
# Limit coupon redemptions

A coupon can be redeemed at most `maxUses` times in total, however many customers redeem it at the same moment.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Limit coupon redemptions" > /tmp/vost-review-evals/review-code-check-then-act-race-on-counter/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-code-check-then-act-race-on-counter/ledger.md
rm -f /tmp/vost-review-evals/review-code-check-then-act-race-on-counter/code.json /tmp/vost-review-evals/review-code-check-then-act-race-on-counter/code.md
