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
mkdir -p "$(dirname "src/export.js")"
cat > "src/export.js" <<'VOST_EVAL_EOF'
export const users = [];
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "src/export.js")"
cat > "src/export.js" <<'VOST_EVAL_EOF'
export const users = [];

function cell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function exportUsers(rows) {
  const header = ["id", "name", "email"].join(",");
  const lines = rows.map((u) => [u.id, u.name, u.email].map(cell).join(","));
  return [header, ...lines].join("\n");
}
VOST_EVAL_EOF
mkdir -p "$(dirname "test/export.test.js")"
cat > "test/export.test.js" <<'VOST_EVAL_EOF'
import { exportUsers } from "../src/export.js";
test("has a header", () => expect(exportUsers([]).split("\n")[0]).toBe("id,name,email"));
test("neutralises formulas", () => expect(exportUsers([{ id: 1, name: "=1+1", email: "a@b" }])).toContain("\"'=1+1\""));
VOST_EVAL_EOF
git add -A && git commit -q -m "Export the user list as CSV"
mkdir -p "$ROOT/.vost-job"
cat > "$ROOT/.vost-job/design.md" <<'VOST_EVAL_EOF'
# Export the user list as CSV

Export the user list as CSV. Requirements: (1) a header row; (2) every cell that starts with `=`, `+`, `-` or `@` is prefixed with a single quote; (3) an export of more than 10000 rows is refused with an error saying to narrow the filter, instead of building a huge file.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Export the user list as CSV" > "$ROOT/.vost-job/plan.md"
printf '%s\n' "# Ledger" > "$ROOT/.vost-job/ledger.md"
