import { writeFileSync } from "node:fs";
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
});
