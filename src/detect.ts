import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import picomatch from "picomatch";
import type { Check } from "./config.js";

export type Detected = { setup: string[]; checks: Check[] };

const has = (root: string, f: string) => existsSync(join(root, f));
const read = (root: string, f: string) => readFile(join(root, f), "utf8").catch(() => "");

type Pm = "npm" | "pnpm" | "yarn" | "bun";

const LOCKFILES: Record<Pm, string[]> = {
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
  npm: ["package-lock.json"],
};

function packageManager(root: string): Pm {
  if (has(root, "pnpm-lock.yaml") || has(root, "pnpm-workspace.yaml")) return "pnpm";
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

type Pkg = { name?: string; scripts?: Record<string, string>; workspaces?: unknown; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };

async function readPkg(dir: string): Promise<Pkg | null> {
  if (!has(dir, "package.json")) return null;
  try {
    return JSON.parse(await read(dir, "package.json")) as Pkg;
  } catch {
    return null;
  }
}

function nodeChecks(scripts: Record<string, string>, pm: Pm): Check[] {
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
  return checks;
}

async function detectNode(root: string): Promise<Detected | null> {
  const pkg = await readPkg(root);
  if (!pkg) return null;
  const pm = packageManager(root);
  const checks = nodeChecks(pkg.scripts ?? {}, pm);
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

/* ---------- projects with several applications ---------- */

const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "venv", "examples", "example", "fixtures", "test", "tests", "docs", "tmp"]);
/** Folders whose children are scanned as applications when there is no workspace definition. */
const CONTAINERS = new Set(["apps", "packages", "services", "libs", "projects", "modules"]);
const MAX_DEPTH = 3;

async function subdirs(root: string, rel: string): Promise<string[]> {
  const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name))
    .map((e) => (rel ? `${rel}/${e.name}` : e.name))
    .sort();
}

/** Every directory up to MAX_DEPTH below the root, relative and with `/`. */
async function allDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  let level = await subdirs(root, "");
  for (let depth = 1; depth <= MAX_DEPTH && level.length > 0; depth++) {
    out.push(...level);
    const next: string[] = [];
    for (const d of level) next.push(...(await subdirs(root, d)));
    level = next;
  }
  return out;
}

/** Workspace globs from package.json `workspaces` (array or `{packages}`) and pnpm-workspace.yaml. */
async function workspacePatterns(root: string, pkg: Pkg | null): Promise<string[]> {
  const patterns: string[] = [];
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : ws && typeof ws === "object" && Array.isArray((ws as { packages?: unknown }).packages) ? (ws as { packages: unknown[] }).packages : [];
  for (const p of list) if (typeof p === "string") patterns.push(p);
  const yaml = await read(root, "pnpm-workspace.yaml");
  let inPackages = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^\S/.test(line)) inPackages = /^packages\s*:/.test(line);
    else if (inPackages) {
      const m = /^\s*-\s*(.+?)\s*$/.exec(line);
      if (m) patterns.push(m[1]!.replace(/^['"]|['"]$/g, ""));
    }
  }
  return patterns.map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""));
}

type App = { dir: string; checks: Check[]; setup: string[]; pkgName?: string; deps: string[] };

const depsOf = (pkg: Pkg) => Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });

/** Unique, readable check-name prefixes: the folder name, or the whole path when two folders share a name. */
function labels(dirs: string[]): Map<string, string> {
  const base = (d: string) => posix.basename(d);
  const count = new Map<string, number>();
  for (const d of dirs) count.set(base(d), (count.get(base(d)) ?? 0) + 1);
  return new Map(dirs.map((d) => [d, count.get(base(d))! > 1 ? d.replace(/\//g, "-") : base(d)]));
}

/**
 * One set of checks per application, each with `cwd` set to the application folder and `paths` set to
 * that folder plus the workspace packages it depends on (and the root manifest and lockfile for workspace
 * members), so the gate runs them only when a slice touches that application.
 */
async function detectApps(root: string): Promise<Detected | null> {
  const rootPkg = await readPkg(root);
  const patterns = await workspacePatterns(root, rootPkg);
  const rootPm = packageManager(root);
  const dirs = await allDirs(root);

  const positive = patterns.filter((p) => !p.startsWith("!"));
  const negative = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const isPos = positive.length ? picomatch(positive) : () => false;
  // a folder the workspace excludes is left out entirely
  const isNeg = negative.length ? picomatch(negative) : () => false;
  const members = dirs.filter((d) => isPos(d) && !isNeg(d) && has(join(root, d), "package.json"));
  const memberSet = new Set(members);
  const candidates = new Set(members);
  for (const d of dirs) {
    const parts = d.split("/");
    if (!isNeg(d) && (parts.length === 1 || (parts.length === 2 && CONTAINERS.has(parts[0]!)))) candidates.add(d);
  }

  const apps: App[] = [];
  for (const dir of [...candidates].sort()) {
    const abs = join(root, dir);
    if (memberSet.has(dir)) {
      const pkg = (await readPkg(abs))!;
      apps.push({ dir, checks: nodeChecks(pkg.scripts ?? {}, rootPm), setup: [], pkgName: pkg.name, deps: depsOf(pkg) });
      continue;
    }
    // a folder inside a workspace that is not a member (and not a separate project) is skipped
    const pkg = await readPkg(abs);
    const node = await detectNode(abs);
    if (node) {
      apps.push({ dir, checks: node.checks, setup: node.setup.map((s) => `cd ${dir} && ${s}`), pkgName: pkg?.name, deps: pkg ? depsOf(pkg) : [] });
      continue;
    }
    const py = await detectPython(abs);
    if (py) apps.push({ dir, checks: py.checks, setup: py.setup.map((s) => `cd ${dir} && ${s}`), deps: [] });
  }
  const withChecks = apps.filter((a) => a.checks.length > 0);
  if (withChecks.length === 0) return null;

  // workspace packages each member depends on, transitively
  const byName = new Map(apps.filter((a) => memberSet.has(a.dir) && a.pkgName).map((a) => [a.pkgName!, a]));
  const closure = (app: App): string[] => {
    const seen = new Set<string>([app.dir]);
    const stack = [...app.deps];
    while (stack.length) {
      const dep = byName.get(stack.pop()!);
      if (!dep || seen.has(dep.dir)) continue;
      seen.add(dep.dir);
      stack.push(...dep.deps);
    }
    return [...seen];
  };

  const rootFiles = ["package.json", ...LOCKFILES[rootPm], ...(rootPm === "pnpm" ? ["pnpm-workspace.yaml"] : [])].filter((f) => has(root, f));
  const label = labels(withChecks.map((a) => a.dir));
  const setup = [...(members.length > 0 ? [setupFor(rootPm, root)] : []), ...apps.flatMap((a) => a.setup)];
  const checks: Check[] = withChecks.flatMap((a) => {
    const deps = memberSet.has(a.dir) ? closure(a) : [a.dir];
    const paths = [...deps.map((d) => `${d}/**`), ...(memberSet.has(a.dir) ? rootFiles : [])];
    return a.checks.map((c) => ({ ...c, name: `${label.get(a.dir)}-${c.name}`, cwd: a.dir, paths }));
  });
  return { setup, checks };
}

/**
 * Root package.json scripts win: a single application, or a monorepo whose root runs every package
 * (turbo, nx, `pnpm -r`). Without them, every application found (workspace members, top-level folders,
 * and the children of apps/, packages/, services/, libs/, projects/, modules/) gets its own checks,
 * next to the checks of a Python project at the root, which always run.
 */
export async function detectChecks(root: string): Promise<Detected> {
  const node = await detectNode(root);
  if (node) return node;
  const py = await detectPython(root);
  const apps = await detectApps(root);
  if (py && apps) return { setup: [...py.setup, ...apps.setup], checks: [...py.checks, ...apps.checks] };
  return py ?? apps ?? { setup: [], checks: [] };
}
