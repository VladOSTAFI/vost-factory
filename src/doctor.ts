import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { run as realRun, type Runner } from "./exec.js";
import type { Project } from "./paths.js";

/** `warn` marks a finding that never fails the run (ok is false, but only a warning). */
export type Finding = { check: string; ok: boolean; fix?: string; detail?: string; warn?: boolean };

export type DoctorDeps = { run?: Runner; nodeVersion?: string };

export const MIN = { node: "22.0.0", git: "2.36.0", gh: "2.90.0", claude: "2.1.332" } as const;

function parseVersion(text: string): number[] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

function atLeast(have: number[], min: string): boolean {
  const want = parseVersion(min) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export async function doctor(project: Project, deps: DoctorDeps = {}): Promise<Finding[]> {
  const run = deps.run ?? realRun;
  const cwd = project.root;
  const sh = (cmd: string, args: string[]) => run(cmd, args, { cwd, timeoutMs: 30_000 });
  const findings: Finding[] = [];

  async function version(check: string, cmd: string, args: string[], min: string, fix: string): Promise<void> {
    const r = await sh(cmd, args);
    const v = r.code === 0 ? parseVersion(r.stdout) : null;
    if (!v) {
      findings.push({ check, ok: false, fix: `${cmd} not found or its version could not be read. ${fix}` });
    } else if (!atLeast(v, min)) {
      findings.push({ check, ok: false, detail: v.join("."), fix: `need ${min} or newer, found ${v.join(".")}. ${fix}` });
    } else {
      findings.push({ check, ok: true, detail: v.join(".") });
    }
  }

  const node = parseVersion(deps.nodeVersion ?? process.versions.node);
  findings.push(
    node && atLeast(node, MIN.node)
      ? { check: "node", ok: true, detail: node.join(".") }
      : { check: "node", ok: false, fix: `need Node ${MIN.node} or newer. Install it from https://nodejs.org` },
  );
  await version("git", "git", ["--version"], MIN.git, "Install a newer Git: brew install git");
  await version("gh", "gh", ["--version"], MIN.gh, "Upgrade the GitHub CLI: brew upgrade gh");
  await version(
    "claude",
    "claude",
    ["--version"],
    MIN.claude,
    "Update Claude Code: npm install -g @anthropic-ai/claude-code@latest",
  );

  // read first: with publish "local" the GitHub-only checks are not needed; an unreadable config keeps them required
  let remote = "origin";
  let local = false;
  let configFinding: Finding | null = null;
  try {
    const { config } = await loadConfig(project);
    remote = config.remote;
    local = config.publish === "local";
    configFinding = { check: "config", ok: true };
  } catch (e) {
    // no config file yet (init has not run) is not a finding; an invalid one is
    if (existsSync(join(project.vostDir, "config.json"))) {
      configFinding = { check: "config", ok: false, detail: (e as Error).message, fix: "fix .vost/config.json (or run /vost:init again)" };
    }
  }
  const notNeeded = (check: string): Finding => ({ check, ok: true, detail: "not needed with publish: local" });

  if (local) {
    findings.push(notNeeded("gh stack"), notNeeded("gh auth"), notNeeded("push permission"));
  } else {
    const ext = await sh("gh", ["extension", "list"]);
    findings.push(
      ext.code === 0 && ext.stdout.includes("github/gh-stack")
        ? { check: "gh stack", ok: true }
        : { check: "gh stack", ok: false, fix: "gh extension install github/gh-stack" },
    );

    const auth = await sh("gh", ["auth", "status"]);
    findings.push(
      auth.code === 0 ? { check: "gh auth", ok: true } : { check: "gh auth", ok: false, fix: "gh auth login" },
    );

    const perm = await sh("gh", ["repo", "view", "--json", "viewerPermission", "-q", ".viewerPermission"]);
    const level = perm.stdout.trim();
    findings.push(
      perm.code === 0 && ["WRITE", "MAINTAIN", "ADMIN"].includes(level)
        ? { check: "push permission", ok: true, detail: level }
        : {
            check: "push permission",
            ok: false,
            fix: "You need write access to this repository on GitHub (and a GitHub remote); ask the owner or fork it.",
          },
    );
  }

  if (configFinding) findings.push(configFinding);
  if (local) {
    findings.push(notNeeded("remote"));
  } else {
    const url = await sh("git", ["remote", "get-url", remote]);
    findings.push(
      url.code === 0
        ? { check: "remote", ok: true, detail: `${remote} ${url.stdout.trim()}` }
        : { check: "remote", ok: false, fix: `git remote add ${remote} <url>` },
    );
  }

  const rerere = await sh("git", ["config", "--get", "rerere.enabled"]);
  findings.push(
    rerere.stdout.trim() === "true"
      ? { check: "rerere", ok: true }
      : { check: "rerere", ok: false, warn: true, fix: "git config --global rerere.enabled true (reuses conflict resolutions when restacking)" },
  );

  const plugins = await sh("claude", ["plugin", "list"]);
  if (plugins.code === 0 && superpowersEnabled(plugins.stdout)) {
    findings.push({
      check: "superpowers plugin",
      ok: false,
      warn: true,
      fix: "The superpowers plugin is enabled; its skills can overlap with vost's. Disable it for factory sessions: claude plugin disable superpowers",
    });
  } else {
    findings.push({ check: "superpowers plugin", ok: true });
  }

  return findings;
}

function superpowersEnabled(listing: string): boolean {
  const lines = listing.split("\n");
  const i = lines.findIndex((l) => /superpowers/i.test(l));
  if (i < 0) return false;
  // The entry runs until the next line that starts a new plugin (non-indented, with an @).
  let block = lines[i] ?? "";
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j] ?? "";
    if (/^\S.*@/.test(l)) break;
    block += `\n${l}`;
  }
  return !/disabled/i.test(block);
}
