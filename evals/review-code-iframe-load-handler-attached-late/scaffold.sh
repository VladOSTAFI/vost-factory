#!/usr/bin/env bash
# Builds the planted repository in the current directory: branch main is the base, branch feature/eval holds the change.
# Job folder files (design, plan, ledger) go to /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late, outside the worktree.
set -euo pipefail
git init -q -b main .
git config user.email eval@example.com
git config user.name "vost eval"
mkdir -p "$(dirname "public/widget.js")"
cat > "public/widget.js" <<'VOST_EVAL_EOF'
export function mountWidget(host, url) {
  host.textContent = "Widget unavailable";
}
VOST_EVAL_EOF
git add -A && git commit -q -m "base"
git checkout -q -b feature/eval
mkdir -p "$(dirname "public/widget.js")"
cat > "public/widget.js" <<'VOST_EVAL_EOF'
export async function mountWidget(host, url) {
  const frame = document.createElement("iframe");
  frame.src = url;
  host.append(frame);
  let loaded = false;
  const settings = await fetch("/api/widget-settings").then((r) => r.json());
  frame.addEventListener("load", () => { loaded = true; });
  setTimeout(() => {
    if (!loaded) host.replaceChildren(Object.assign(document.createElement("a"), { href: url, textContent: settings.linkText }));
  }, 5000);
}
VOST_EVAL_EOF
git add -A && git commit -q -m "Embed the partner widget with a fallback link"
mkdir -p /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late
cat > /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late/design.md <<'VOST_EVAL_EOF'
# Embed the partner widget with a fallback link

Show the partner widget in an iframe. If the widget has not loaded after 5 seconds, replace it with a plain link to the widget page. The fallback must never show when the widget loaded.
VOST_EVAL_EOF
printf '%s\n' "### Task 1: Embed the partner widget with a fallback link" > /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late/plan.md
printf '%s\n' "# Ledger" > /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late/ledger.md
rm -f /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late/code.json /tmp/vost-review-evals/review-code-iframe-load-handler-attached-late/code.md
