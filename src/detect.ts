import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Check } from "./config.js";

export type Detected = { setup: string[]; checks: Check[] };

const has = (root: string, f: string) => existsSync(join(root, f));
const read = (root: string, f: string) => readFile(join(root, f), "utf8").catch(() => "");

type Pm = "npm" | "pnpm" | "yarn" | "bun";

function packageManager(root: string): Pm {
  if (has(root, "pnpm-lock.yaml")) return "pnpm";
  if (has(root, "yarn.lock")) return "yarn";
  if (has(root, "bun.lock") || has(root, "bun.lockb")) return "bun";
  return "npm";
}

function setupFor(pm: Pm, root: string): string {
  if (pm === "npm") return has(root, "package-lock.json") ? "npm ci --prefer-offline" : "npm install";
  return `${pm} install --frozen-lockfile`;
}

const NODE_CHECKS: { name: string; scripts: string[]; timeoutSec: number }[] = [
  { name: "types", scripts: ["typecheck", "type-check", "types", "tsc"], timeoutSec: 300 },
  { name: "lint", scripts: ["lint"], timeoutSec: 300 },
  { name: "test", scripts: ["test"], timeoutSec: 900 },
  { name: "build", scripts: ["build"], timeoutSec: 900 },
];

async function detectNode(root: string): Promise<Detected | null> {
  if (!has(root, "package.json")) return null;
  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(await read(root, "package.json")) as { scripts?: Record<string, string> };
    scripts = pkg.scripts ?? {};
  } catch {
    return null;
  }
  const pm = packageManager(root);
  const checks: Check[] = [];
  for (const spec of NODE_CHECKS) {
    const script = spec.scripts.find((s) => typeof scripts[s] === "string");
    if (!script) continue;
    let cmd = `${pm} run ${script}`;
    const body = scripts[script] ?? "";
    if (spec.name === "test" && /\bvitest\b/.test(body) && !/\b(run|--run)\b/.test(body)) {
      cmd += pm === "npm" ? " -- --run" : " --run";
    }
    checks.push({ name: spec.name, run: cmd, timeoutSec: spec.timeoutSec });
  }
  if (checks.length === 0) return null;
  return { setup: [setupFor(pm, root)], checks };
}

async function detectPython(root: string): Promise<Detected | null> {
  const pyproject = await read(root, "pyproject.toml");
  const isPython = pyproject !== "" || has(root, "requirements.txt") || has(root, "setup.cfg") || has(root, "pytest.ini");
  if (!isPython) return null;

  const prefix = has(root, "uv.lock") ? "uv run " : has(root, "poetry.lock") ? "poetry run " : "";
  const setup = has(root, "uv.lock")
    ? ["uv sync"]
    : has(root, "poetry.lock")
      ? ["poetry install"]
      : has(root, "requirements.txt")
        ? ["pip install -r requirements.txt"]
        : [];
  const dev = has(root, "requirements-dev.txt") ? await read(root, "requirements-dev.txt") : "";
  const mentions = (tool: string) =>
    pyproject.includes(`[tool.${tool}`) || new RegExp(`\\b${tool}\\b`).test(dev);

  const checks: Check[] = [];
  if (mentions("ruff") || has(root, "ruff.toml") || has(root, ".ruff.toml")) {
    checks.push({ name: "lint", run: `${prefix}ruff check .`, timeoutSec: 300 });
  }
  if (mentions("mypy") || has(root, "mypy.ini")) {
    checks.push({ name: "types", run: `${prefix}mypy .`, timeoutSec: 300 });
  }
  if (mentions("pytest") || has(root, "pytest.ini") || has(root, "tox.ini")) {
    checks.push({ name: "test", run: `${prefix}pytest`, timeoutSec: 900 });
  }
  if (checks.length === 0) return null;
  return { setup, checks };
}

export async function detectChecks(root: string): Promise<Detected> {
  return (await detectNode(root)) ?? (await detectPython(root)) ?? { setup: [], checks: [] };
}
