import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { JobSchema } from "../src/job/schema.js";
import { dispatchModel, jobSettings, resolveModels, resolveSettings } from "../src/settings.js";
import { baseConfig } from "./factory.js";

const job = (over: Record<string, unknown> = {}) =>
  JobSchema.parse({
    schemaVersion: 1, id: "001-job", title: "t", source: { type: "text", ref: "x", sha256: "a".repeat(64) },
    base: "main", state: "building", createdAt: "t", updatedAt: "t", ...over,
  });

describe("resolveModels", () => {
  it("keeps today's models without a models key", () => {
    expect(resolveModels(parseConfig(baseConfig()))).toEqual({
      sliceLead: "sonnet", implementer: "sonnet", fixer: "sonnet", taskReviewer: "opus",
      reviewerCode: "opus", reviewerSecurity: "opus", reviewerUi: "sonnet",
    });
  });

  it("the string form sets every role", () => {
    expect(Object.values(resolveModels(parseConfig(baseConfig({ models: "opus" }))))).toEqual(Array(7).fill("opus"));
  });

  it("the object form overrides single roles; reviewers.* still feeds reviewer roles", () => {
    const m = resolveModels(parseConfig(baseConfig({ models: { fixer: "haiku" }, reviewers: { code: "claude-x" } })));
    expect(m).toMatchObject({ fixer: "haiku", implementer: "sonnet", taskReviewer: "opus", reviewerCode: "claude-x" });
  });

  it("models.<role> wins over the string form and reviewers", () => {
    expect(resolveModels(parseConfig(baseConfig({ models: { reviewerUi: "haiku" }, reviewers: { ui: "opus" } }))).reviewerUi).toBe("haiku");
  });
});

describe("jobSettings", () => {
  it("a frozen job ignores a changed config", () => {
    const frozen = resolveSettings(parseConfig(baseConfig()));
    const changed = parseConfig(baseConfig({ taskReview: "never", models: "haiku" }));
    expect(jobSettings(job({ settings: frozen }), changed)).toEqual(frozen);
    expect(jobSettings(job(), changed).taskReview).toBe("never");
  });

  it("a fast job never runs task review", () => {
    expect(jobSettings(job({ fast: true }), parseConfig(baseConfig())).taskReview).toBe("never");
  });

  it("dispatchModel leaves default out", () => {
    expect(dispatchModel("default")).toBeUndefined();
    expect(dispatchModel("opus")).toBe("opus");
  });
});
