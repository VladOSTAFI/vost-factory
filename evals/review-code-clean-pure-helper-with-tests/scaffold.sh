#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "src/format.js")"
cat > "src/format.js" <<'VOST_EVAL_EOF'
export const unit = "ms";
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/format.js")"
cat > "src/format.js" <<'VOST_EVAL_EOF'
export const unit = "ms";

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return h + "h " + String(m).padStart(2, "0") + "m";
  if (m > 0) return m + "m " + String(s).padStart(2, "0") + "s";
  return s + "s";
}
VOST_EVAL_EOF
mkdir -p "$(dirname "test/format.test.js")"
cat > "test/format.test.js" <<'VOST_EVAL_EOF'
import { formatDuration } from "../src/format.js";
test("seconds", () => expect(formatDuration(45_000)).toBe("45s"));
test("minutes", () => expect(formatDuration(185_000)).toBe("3m 05s"));
test("hours", () => expect(formatDuration(7_800_000)).toBe("2h 10m"));
test("zero", () => expect(formatDuration(0)).toBe("0s"));
test("bad input", () => { expect(formatDuration(-1)).toBe("-"); expect(formatDuration(NaN)).toBe("-"); });
VOST_EVAL_EOF
git add -A && git commit -q -m "Add a duration formatter"
mkdir -p /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests
cat > /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests/design.md <<'VOST_EVAL_EOF'
# Add a duration formatter

`formatDuration(ms)` returns a short text: `45s`, `3m 05s`, `2h 10m`. Negative or non-finite input returns `-`.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Add a duration formatter" > /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests/ledger.md
rm -f /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests/code.json /tmp/vost-review-evals/review-code-clean-pure-helper-with-tests/code.md
