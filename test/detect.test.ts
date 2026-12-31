import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectChecks } from "../src/detect.js";
import { tmpDir } from "./helpers.js";

const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

describe("detectChecks", () => {
  it("detects pnpm from pnpm-lock.yaml", async () => {
    const d = tmpDir();
    writeFileSync(join(d, "package.json"), pkg({ lint: "eslint .", test: "jest", build: "tsc" }));
    writeFileSync(join(d, "pnpm-lock.yaml"), "");
    const r = await detectChecks(d);
    expect(r.setup).toEqual(["pnpm install --frozen-lockfile"]);
    expect(r.checks.map((c) => c.run)).toEqual(["pnpm run lint", "pnpm run test", "pnpm run build"]);
  });

  it("uses npm by default and adds --run for vitest", async () => {
    const d = tmpDir();
    writeFileSync(join(d, "package.json"), pkg({ typecheck: "tsc --noEmit", test: "vitest" }));
    writeFileSync(join(d, "package-lock.json"), "{}");
    const r = await detectChecks(d);
    expect(r.setup).toEqual(["npm ci --prefer-offline"]);
    expect(r.checks.map((c) => c.run)).toEqual(["npm run typecheck", "npm run test -- --run"]);
    expect(r.checks[0]).toMatchObject({ name: "types", timeoutSec: 300 });
  });

  it("detects yarn and bun", async () => {
    const y = tmpDir();
    writeFileSync(join(y, "package.json"), pkg({ test: "jest" }));
    writeFileSync(join(y, "yarn.lock"), "");
    expect((await detectChecks(y)).checks[0]?.run).toBe("yarn run test");
    const b = tmpDir();
    writeFileSync(join(b, "package.json"), pkg({ test: "jest" }));
    writeFileSync(join(b, "bun.lock"), "");
    expect((await detectChecks(b)).setup).toEqual(["bun install --frozen-lockfile"]);
  });

  it("detects a python project with ruff, mypy and pytest", async () => {
    const d = tmpDir();
    writeFileSync(
      join(d, "pyproject.toml"),
      "[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n[tool.pytest.ini_options]\n",
    );
    writeFileSync(join(d, "uv.lock"), "");
    const r = await detectChecks(d);
    expect(r.setup).toEqual(["uv sync"]);
    expect(r.checks.map((c) => c.run)).toEqual(["uv run ruff check .", "uv run mypy .", "uv run pytest"]);
  });

  it("returns nothing for an unknown project", async () => {
    expect(await detectChecks(tmpDir())).toEqual({ setup: [], checks: [] });
  });

  it("a monorepo whose root has scripts keeps the root checks", async () => {
    const d = tmpDir();
    writeFileSync(join(d, "package.json"), JSON.stringify({ workspaces: ["apps/*"], scripts: { test: "turbo run test" } }));
    write(d, "apps/web/package.json", pkg({ test: "jest" }));
    const r = await detectChecks(d);
    expect(r.checks).toEqual([{ name: "test", run: "npm run test", timeoutSec: 900 }]);
  });

  it("gives every workspace member its own checks, with the packages it depends on in paths", async () => {
    const d = tmpDir();
    writeFileSync(join(d, "package.json"), JSON.stringify({ private: true }));
    writeFileSync(join(d, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - \"packages/*\"\n  - '!packages/ignored'\n");
    writeFileSync(join(d, "pnpm-lock.yaml"), "");
    write(d, "apps/web/package.json", JSON.stringify({ name: "web", scripts: { typecheck: "tsc", test: "vitest" }, dependencies: { "@acme/ui": "workspace:*" } }));
    write(d, "packages/ui/package.json", JSON.stringify({ name: "@acme/ui", scripts: { test: "vitest run" }, dependencies: { "@acme/tokens": "workspace:*" } }));
    write(d, "packages/tokens/package.json", JSON.stringify({ name: "@acme/tokens" }));
    write(d, "packages/ignored/package.json", pkg({ test: "jest" }));
    const r = await detectChecks(d);
    expect(r.setup).toEqual(["pnpm install --frozen-lockfile"]);
    expect(r.checks).toEqual([
      { name: "web-types", run: "pnpm run typecheck", timeoutSec: 300, cwd: "apps/web", paths: ["apps/web/**", "packages/ui/**", "packages/tokens/**", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"] },
      { name: "web-test", run: "pnpm run test --run", timeoutSec: 900, cwd: "apps/web", paths: ["apps/web/**", "packages/ui/**", "packages/tokens/**", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"] },
      { name: "ui-test", run: "pnpm run test", timeoutSec: 900, cwd: "packages/ui", paths: ["packages/ui/**", "packages/tokens/**", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"] },
    ]);
  });

  it("detects separate applications without a workspace, each installed in its own folder", async () => {
    const d = tmpDir();
    write(d, "frontend/package.json", pkg({ lint: "eslint ." }));
    write(d, "frontend/package-lock.json", "{}");
    write(d, "services/api/pyproject.toml", "[tool.pytest.ini_options]\n");
    write(d, "services/api/uv.lock", "");
    write(d, "node_modules/junk/package.json", pkg({ test: "x" }));
    const r = await detectChecks(d);
    expect(r.setup).toEqual(["cd frontend && npm ci --prefer-offline", "cd services/api && uv sync"]);
    expect(r.checks).toEqual([
      { name: "frontend-lint", run: "npm run lint", timeoutSec: 300, cwd: "frontend", paths: ["frontend/**"] },
      { name: "api-test", run: "uv run pytest", timeoutSec: 900, cwd: "services/api", paths: ["services/api/**"] },
    ]);
  });

  it("uses the whole path when two applications share a folder name", async () => {
    const d = tmpDir();
    write(d, "apps/admin/package.json", pkg({ test: "jest" }));
    write(d, "services/admin/package.json", pkg({ test: "jest" }));
    const names = (await detectChecks(d)).checks.map((c) => c.name);
    expect(names).toEqual(["apps-admin-test", "services-admin-test"]);
  });

  it("keeps root Python checks next to the checks of a frontend folder", async () => {
    const d = tmpDir();
    writeFileSync(join(d, "pyproject.toml"), "[tool.ruff]\n");
    write(d, "web/package.json", pkg({ test: "jest" }));
    const r = await detectChecks(d);
    expect(r.checks.map((c) => c.name)).toEqual(["lint", "web-test"]);
    expect(r.checks[0]!.paths).toBeUndefined();
  });
});

function write(root: string, file: string, text: string) {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), text);
}
