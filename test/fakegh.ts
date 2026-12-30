import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "vitest";
import { tmpDir } from "./helpers.js";

export const FAKE_GH = join(import.meta.dirname, "fakes", "gh");

/** Points the fake gh at fresh log/script/stack files for one test. */
export function fakeGh(rules: object[] = []) {
  const dir = tmpDir("vost-gh-");
  const files = { log: join(dir, "log.jsonl"), script: join(dir, "script.json"), stack: join(dir, "stack.json"), prs: join(dir, "prs.json") };
  if (rules.length) writeFileSync(files.script, JSON.stringify(rules));
  process.env.FAKE_GH_LOG = files.log;
  process.env.FAKE_GH_SCRIPT = files.script;
  process.env.FAKE_GH_STACK = files.stack;
  process.env.FAKE_GH_PRS = files.prs;
  const calls = () => (existsSync(files.log) ? readFileSync(files.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; cwd: string }) : []);
  type FakePr = { number: number; url: string; isDraft: boolean; baseRefName: string; headRefName: string; state: string; title: string; body: string };
  const store = () => (existsSync(files.prs) ? (JSON.parse(readFileSync(files.prs, "utf8")) as { next: number; prs: FakePr[] }) : { next: 1, prs: [] as FakePr[] });
  const prs = () => store().prs;
  const editPrs = (change: (prs: FakePr[]) => void) => {
    const d = store();
    change(d.prs);
    writeFileSync(files.prs, JSON.stringify(d));
  };
  return { ...files, calls, prs, editPrs };
}

afterEach(() => {
  delete process.env.FAKE_GH_LOG;
  delete process.env.FAKE_GH_SCRIPT;
  delete process.env.FAKE_GH_STACK;
  delete process.env.FAKE_GH_PRS;
  delete process.env.FAKE_GH_SUBMIT_FAIL_AFTER;
  delete process.env.FAKE_GH_SUBMIT_READY;
});

