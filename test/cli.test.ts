import { describe, expect, it } from "vitest";
import { commands, main } from "../src/cli.js";
import plugin from "../.claude-plugin/plugin.json" with { type: "json" };

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, ctx: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe("cli", () => {
  it("unknown command exits 2 and prints usage", async () => {
    const c = capture();
    const code = await main(["frobnicate"], c.ctx);
    expect(code).toBe(2);
    expect(c.err.join("")).toContain("Usage: vost");
    expect(c.err.join("")).toContain("frobnicate");
  });

  it("lists cost in the usage", async () => {
    const c = capture();
    await main(["--help"], c.ctx);
    expect(c.err.join("")).toContain("vost cost");
  });

  it("vost --version prints the version from plugin.json", async () => {
    const c = capture();
    const code = await main(["--version"], c.ctx);
    expect(code).toBe(0);
    expect(c.out.join("").trim()).toBe(plugin.version);
  });

  it("an unexpected error exits 4 with an internal error message, never 1", async () => {
    commands["boom"] = {
      usage: "test only",
      run: async () => {
        throw new Error("kaboom");
      },
    };
    try {
      const c = capture();
      const code = await main(["boom"], c.ctx);
      expect(code).toBe(4);
      expect(c.err.join("")).toContain("vost: internal error: kaboom");
    } finally {
      delete commands["boom"];
    }
  });
});
