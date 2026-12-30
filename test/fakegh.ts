import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "vitest";
import { tmpDir } from "./helpers.js";

export const FAKE_GH = join(import.meta.dirname, "fakes", "gh");

/** Points the fake gh at fresh log/script/stack files for one test. */
export function fakeGh(rules: object[] = []) {
  const dir = tmpDir("vost-gh-");
  const files = { log: join(dir, "log.jsonl"), script: join(dir, "script.json"), stack: join(dir, "stack.json") };
  if (rules.length) writeFileSync(files.script, JSON.stringify(rules));
  process.env.FAKE_GH_LOG = files.log;
  process.env.FAKE_GH_SCRIPT = files.script;
  process.env.FAKE_GH_STACK = files.stack;
  const calls = () => (existsSync(files.log) ? readFileSync(files.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; cwd: string }) : []);
  return { ...files, calls };
}

afterEach(() => {
  delete process.env.FAKE_GH_LOG;
  delete process.env.FAKE_GH_SCRIPT;
  delete process.env.FAKE_GH_STACK;
});

