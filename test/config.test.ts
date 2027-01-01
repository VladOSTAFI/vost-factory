import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.js";
import { baseConfig } from "./factory.js";
import { VostError } from "../src/errors.js";
import type { Project } from "../src/paths.js";
import { tmpDir } from "./helpers.js";

function project(config: unknown): { p: Project; text: string } {
  const root = tmpDir();
  const vostDir = join(root, ".vost");
  mkdirSync(vostDir, { recursive: true });
  const text = typeof config === "string" ? config : JSON.stringify(config);
  writeFileSync(join(vostDir, "config.json"), text);
  return { p: { root, vostDir, jobsDir: join(vostDir, "jobs"), name: "p" }, text };
}

const check = (name: string) => ({ name, run: `npm run ${name}` });

describe("loadConfig", () => {
  it("rejects an empty checks list", async () => {
    const { p } = project({ schemaVersion: 1, checks: [] });
    await expect(loadConfig(p)).rejects.toThrow(/checks/);
  });

  it("rejects duplicate check names", async () => {
    const { p } = project({ schemaVersion: 1, checks: [check("lint"), check("lint")] });
    await expect(loadConfig(p)).rejects.toThrow(/duplicate/i);
  });

  it("accepts cwd and paths inside the repository and rejects ones that leave it", async () => {
    const ok = project({ schemaVersion: 1, checks: [{ ...check("web"), cwd: "apps/web", paths: ["apps/web/**"] }] });
    expect((await loadConfig(ok.p)).config.checks[0]).toMatchObject({ cwd: "apps/web", paths: ["apps/web/**"] });
    for (const bad of [{ cwd: "../other" }, { cwd: "/tmp" }, { paths: ["../x/**"] }, { paths: [] }]) {
      const { p } = project({ schemaVersion: 1, checks: [{ ...check("web"), ...bad }] });
      await expect(loadConfig(p)).rejects.toThrow(/checks\.0\.(cwd|paths)/);
    }
  });

  it("applies defaults: concurrency 2, maxRounds 3, remote origin", async () => {
    const { p, text } = project({ schemaVersion: 1, checks: [check("test")] });
    const { config, sha256 } = await loadConfig(p);
    expect(config.concurrency).toBe(2);
    expect(config.maxRounds).toBe(3);
    expect(config.remote).toBe("origin");
    expect(config.base).toBe("main");
    expect(config.setup).toEqual([]);
    expect(config.checks[0]?.timeoutSec).toBe(900);
    expect(config.maxCostUsdPerJob).toBeNull();
    expect(sha256).toBe(createHash("sha256").update(text).digest("hex"));
  });

  it("names the invalid field in the error message", async () => {
    const { p } = project({ schemaVersion: 1, concurrency: 0, checks: [check("test")] });
    const err = await loadConfig(p).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VostError);
    expect((err as Error).message).toContain("concurrency");
  });

  it("names a nested field path", async () => {
    const { p } = project({ schemaVersion: 1, checks: [{ name: "x" }] });
    await expect(loadConfig(p)).rejects.toThrow(/checks\.0\.run/);
  });

  it("fails with a hint when config.json is missing or not JSON", async () => {
    const { p } = project("{nope");
    await expect(loadConfig(p)).rejects.toThrow(/config\.json/);
  });
});

describe("1.3.0 fields", () => {
  it("applies the defaults", () => {
    expect(parseConfig(baseConfig())).toMatchObject({ publish: "github", taskReview: "always", fastPath: false, fastPathMaxLines: 300, incrementalReview: false, reviewRules: {} });
    expect(parseConfig(baseConfig()).models).toBeUndefined();
  });

  it("validates models", () => {
    expect(() => parseConfig(baseConfig({ models: "gpt" }))).toThrow(/models.*opus, sonnet, haiku, fable, default/s);
    expect(() => parseConfig(baseConfig({ models: { implementer: "gpt" } }))).toThrow(/models/);
    expect(parseConfig(baseConfig({ models: { implementer: "opus" } })).models).toEqual({ implementer: "opus" });
    expect(parseConfig(baseConfig({ models: "default" })).models).toBe("default");
    expect(parseConfig(baseConfig({ reviewers: { code: "claude-opus-4-1" } })).reviewers.code).toBe("claude-opus-4-1");
  });

  it("validates review rules", () => {
    expect(() => parseConfig(baseConfig({ reviewRules: { security: [{ name: "x" }] } }))).toThrow(/paths or pattern/);
    expect(() => parseConfig(baseConfig({ reviewRules: { ui: [{ name: "x", pattern: "(" }] } }))).toThrow(/pattern/);
    expect(parseConfig(baseConfig({ reviewRules: { security: [{ name: "x", paths: ["a/**"], pattern: "foo" }] } })).reviewRules.security).toHaveLength(1);
  });

  it("the gate hash covers only setup, checks and protectedPaths", async () => {
    const a = project(baseConfig());
    const b = project(baseConfig({ taskReview: "never", models: "opus" }));
    const c = project(baseConfig({ checks: [check("other")] }));
    const [ra, rb, rc] = [await loadConfig(a.p), await loadConfig(b.p), await loadConfig(c.p)];
    expect(rb.gateSha256).toBe(ra.gateSha256);
    expect(rb.sha256).not.toBe(ra.sha256);
    expect(rc.gateSha256).not.toBe(ra.gateSha256);
  });
});
