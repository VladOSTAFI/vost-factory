import { Buffer } from "node:buffer";
// Records and checks the detection rates of the review evals, and keeps the guard file in step.
//   node scripts/review-evals.mjs record <results.json>
//   node scripts/review-evals.mjs compare <results.json>
//   node scripts/review-evals.mjs accept <results.json>
//   node scripts/review-evals.mjs accept --unverified      (only while every baseline rate is null)
// <results.json> comes from: claude plugin eval --case 'review-*' --runs 3 --scaffold --allow-tools Write Bash --ablation none --json <results.json>
// (--scaffold builds the planted repositories, --allow-tools lets the reviewer write its result, --ablation none skips the no-plugin arm.)
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = join(root, "evals", "review-baseline.json");
const guardFile = join(root, "evals", "review-guard.json");
const MIN_RUNS = 3;
const CMD = "claude plugin eval --case 'review-*' --runs 3 --scaffold --allow-tools Write Bash --ablation none --json r.json";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return fail(`cannot read ${file}: ${e.message}`);
  }
};

/** Per case name: { runs, detected } from a `claude plugin eval --json` result. Only review cases count. */
function readResults(file) {
  const data = readJson(file);
  const list = [data.cases, data.results, data.resolvedCases, data.aggregate?.cases, data].find(Array.isArray) ?? Object.values(data.cases ?? {});
  const out = {};
  for (const c of list) {
    const name = c.name ?? c.case ?? c.case_name ?? c.id;
    if (typeof name !== "string" || !name.startsWith("review-")) continue;
    if (Array.isArray(c.runs)) {
      const detected = c.runs.filter((r) => r.passed === true || r.pass === true || r.ok === true || (typeof r.score === "number" && r.score >= 1)).length;
      out[name] = { runs: c.runs.length, detected };
    } else {
      const runs = c.runs ?? c.run_count ?? c.n_runs;
      const rate = c.pass_rate ?? c.score;
      if (typeof runs !== "number" || typeof rate !== "number") return fail(`${file}: case ${name} has neither a list of runs nor runs and pass_rate`);
      out[name] = { runs, detected: Math.round(rate * runs) };
    }
  }
  if (Object.keys(out).length === 0) fail(`${file}: no review-* case found`);
  return out;
}

function compare(results, baseline) {
  let bad = 0;
  for (const [name, entry] of Object.entries(baseline.cases)) {
    const got = results[name];
    if (entry.rate === null) console.log(`${name}: no baseline, skipped`);
    else if (!got) {
      console.log(`${name}: MISSING from the results (baseline ${entry.rate})`);
      bad++;
    } else {
      const rate = got.detected / got.runs;
      const low = rate < entry.rate;
      console.log(`${name}: ${rate.toFixed(2)} vs baseline ${entry.rate.toFixed(2)}${low ? "  BELOW BASELINE" : ""}`);
      if (low) bad++;
    }
  }
  return bad;
}

const sha = (text) => createHash("sha256").update(text).digest("hex");

/** The resolved default reviewer models (the values, not config.ts), through the source itself. */
async function modelsHash() {
  const { build } = await import("esbuild");
  const built = await build({
    stdin: {
      contents: `import { parseConfig } from "./src/config.ts"; import { resolveModels } from "./src/settings.ts";
const m = resolveModels(parseConfig({ schemaVersion: 1, checks: [{ name: "t", run: "true" }] }));
export default JSON.stringify({ reviewerCode: m.reviewerCode, reviewerSecurity: m.reviewerSecurity, reviewerUi: m.reviewerUi });`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  return sha(mod.default);
}

/** SHA-256 of every guarded file, plus the resolved reviewer models under "models". Keep in step with test/evals.test.ts. */
async function currentHashes() {
  const files = [
    ...readdirSync(join(root, "agents")).filter((f) => /^reviewer-.*\.md$/.test(f)).map((f) => `agents/${f}`),
    "src/commands/review-start.ts",
    "src/prompts/reviewer.ts",
    "src/reviewRules.ts",
    "src/reviews.ts",
  ].sort();
  const hashes = {};
  for (const f of files) hashes[f] = sha(readFileSync(join(root, f), "utf8"));
  hashes.models = await modelsHash();
  return hashes;
}

const args = process.argv.slice(2);
const command = args[0];
const unverified = args.includes("--unverified");
const file = args.slice(1).find((a) => !a.startsWith("--"));
const baseline = readJson(baselineFile);

if (command === "record") {
  if (!file) fail("usage: review-evals.mjs record <results.json>");
  const results = readResults(file);
  const short = Object.entries(results).filter(([, r]) => r.runs < MIN_RUNS);
  if (short.length) fail(`refusing to record: a baseline needs at least ${MIN_RUNS} runs per case; too few for ${short.map(([n, r]) => `${n} (${r.runs})`).join(", ")}. Run again with --runs ${MIN_RUNS} or more.`);
  if (Object.values(results).every((r) => r.detected === 0)) fail(`refusing to record: no case detected anything, not even the clean ones pass, so the runs most likely produced no results. Check that the run used --scaffold --allow-tools Write Bash: ${CMD}`);
  for (const name of Object.keys(baseline.cases)) {
    const r = results[name];
    if (r) baseline.cases[name] = { runs: r.runs, detected: r.detected, rate: r.detected / r.runs };
    else console.log(`${name}: not in the results, baseline unchanged`);
  }
  writeFileSync(baselineFile, JSON.stringify(baseline, null, 2) + "\n");
  console.log(`recorded ${Object.keys(results).length} case(s) in evals/review-baseline.json`);
} else if (command === "compare") {
  if (!file) fail("usage: review-evals.mjs compare <results.json>");
  process.exit(compare(readResults(file), baseline) > 0 ? 1 : 0);
} else if (command === "accept") {
  const allNull = Object.values(baseline.cases).every((c) => c.rate === null);
  if (unverified) {
    if (!allNull) fail("refusing --unverified: the baseline already holds rates, so the guard may only be accepted after a passing compare (node scripts/review-evals.mjs accept <results.json>).");
  } else {
    if (allNull) fail("refusing to accept: the baseline is empty. Fill it first: claude plugin eval --case 'review-*' --runs 3 --scaffold --allow-tools Write Bash --ablation none --json r.json, then node scripts/review-evals.mjs record r.json. Until then, node scripts/review-evals.mjs accept --unverified updates the guard and marks it unverified.");
    if (!file) fail("usage: review-evals.mjs accept <results.json>");
    if (compare(readResults(file), baseline) > 0) fail("refusing to accept: a case fell below its baseline.");
  }
  writeFileSync(guardFile, JSON.stringify({ verified: !unverified, hashes: await currentHashes() }, null, 2) + "\n");
  console.log(`evals/review-guard.json updated${unverified ? " (unverified)" : ""}`);
} else {
  fail("usage: review-evals.mjs record|compare|accept [--unverified] [results.json]");
}
