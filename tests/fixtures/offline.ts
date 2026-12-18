// Offline harness shared by the tests and by the crash-test child process.
// Real: git, node --test, the Red-First CLI and its Omega workflow.
// Faked: SonarQube Cloud, the GitHub API and the Tirion executable (tests/fixtures/fake-tirion.mjs).
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkout, type GitHub, type Pull } from "../../src/github.js";
import type { Sonar } from "../../src/sonar.js";
import type { Ports } from "../../src/workflow.js";
import type { Finding } from "../../src/verify.js";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT = resolve(HERE, "../..");
export const FIXTURE_TARGET = join(HERE, "target-repo");
export const FAKE_TIRION = join(HERE, "fake-tirion.mjs");

export const FINDING: Finding = {
  issue_key: "FIXTURE-S2871",
  rule: "javascript:S2871",
  file: "src/sort.js",
  issue_url: "https://sonarcloud.io/project/issues?id=fixture&open=FIXTURE-S2871",
  component: "fixture:src/sort.js",
  line: 4,
  message: "Provide a compare function so numeric arrays are sorted by value.",
  type: "CODE_SMELL",
  severity: "MAJOR",
  status: "OPEN",
};

export type Offline = {
  root: string;
  targetDir: string;
  fixtureDir: string;
  ports: Partial<Ports>;
  deps: { ports: Partial<Ports>; clock: () => Date };
  clock: { advanceMinutes: (m: number) => void; at: () => string };
  calls: () => { tirion: { step: string }[]; ghCreate: number; ghMerge: number };
  readState: (runId: string) => Record<string, unknown> | null;
  readLog: () => Record<string, unknown>[];
};

export type OfflineOptions = {
  mode?: string;
  gateResult?: string;
  issueStatus?: string;
  finding?: Finding;
  /** Reuse an existing project root (a restarted child process does this). */
  root?: string;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();
}

export function makeOffline(opts: OfflineOptions = {}): Offline {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "red-first-test-"));
  const fixtureDir = join(root, ".fixture");
  mkdirSync(fixtureDir, { recursive: true });
  const origin = join(root, "origin.git");
  if (!existsSync(origin)) {
    const seed = join(root, "seed");
    cpSync(FIXTURE_TARGET, seed, { recursive: true });
    git(seed, "init", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "fixture target");
    git(root, "init", "--bare", "-q", origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "-q", "origin", "main");
    // Lets a child process started in `root` resolve `--import tsx`.
    symlinkSync(join(PROJECT, "node_modules"), join(root, "node_modules"), "dir");
  }

  const targetDir = join(root, ".target");
  const target = checkout(targetDir, origin, "");

  let offsetMs = 0;
  const clock = {
    advanceMinutes: (m: number) => {
      offsetMs += m * 60_000;
    },
    at: () => new Date(Date.now() + offsetMs).toISOString(),
  };

  const finding = opts.finding ?? FINDING;
  let lastMerged = "b".repeat(40);
  const fakeSonar = {
    scan: async (exclude: string[]) => (exclude.includes(finding.issue_key) ? [] : [finding]),
    gate: async () => opts.gateResult ?? "OK",
    issue: async () => opts.issueStatus ?? "RESOLVED",
    analysis: async () => ({ sha: lastMerged, url: "https://sonarcloud.io/project/activity?id=fixture" }),
  } as unknown as Sonar;

  const prs = new Map<number, Pull>();
  let ghCreate = 0;
  let ghMerge = 0;
  const fakeGithub = {
    find: async (c: { branch: string }) => [...prs.values()].find((p) => p.pr_url.endsWith("/" + c.branch)) ?? null,
    create: async (c: { branch: string; evidence: { fix_sha: string | null; base_sha: string | null } }) => {
      ghCreate += 1;
      const pr: Pull = {
        pr_number: prs.size + 1,
        pr_url: "https://github.com/mg/fixture/pull/" + c.branch,
        head_sha: c.evidence.fix_sha ?? "",
        base_sha: c.evidence.base_sha ?? "",
        merged: null,
      };
      prs.set(pr.pr_number, pr);
      return { ...pr };
    },
    head: async (c: { evidence: { pr_number: number | null } }) => {
      const pr = prs.get(c.evidence.pr_number ?? -1);
      if (pr === undefined) throw new Error("no PR");
      return { ...pr };
    },
    check: async () => ({ check: "success", url: "https://github.com/mg/fixture/runs/1" }),
    merge: async (c: { evidence: { pr_number: number | null } }) => {
      ghMerge += 1;
      const pr = prs.get(c.evidence.pr_number ?? -1);
      if (pr === undefined) throw new Error("no PR");
      // A fast-forward "merge": move origin main to the PR head commit so containment is real.
      target.git("push", origin, pr.head_sha + ":refs/heads/main");
      lastMerged = pr.head_sha;
      pr.merged = lastMerged;
      return lastMerged;
    },
  } as unknown as GitHub;

  const ports: Partial<Ports> = {
    sonar: fakeSonar,
    github: fakeGithub,
    target,
    clock: () => new Date(Date.now() + offsetMs),
  };

  return {
    root,
    targetDir,
    fixtureDir,
    ports,
    deps: { ports, clock: () => new Date(Date.now() + offsetMs) },
    clock,
    calls: () => {
      const file = join(fixtureDir, "tirion-calls.jsonl");
      const tirion = existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as { step: string })
        : [];
      return { tirion, ghCreate, ghMerge };
    },
    readState: (runId: string) => {
      const path = join(root, "state", runId + ".json");
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : null;
    },
    readLog: () => {
      const path = join(root, "runs", "night-shift.log");
      return existsSync(path)
        ? readFileSync(path, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];
    },
  };
}

export function setOfflineEnv(o: Offline, mode: string): void {
  process.env["TARGET_REPO"] = "mg/fixture";
  process.env["SONAR_PROJECT_KEY"] = "fixture";
  process.env["TEST_CMD"] = "node --test";
  process.env["TIRION_CMD"] = FAKE_TIRION;
  process.env["RED_FIRST_TEST_MODE"] = mode;
  process.env["RED_FIRST_FIXTURE_DIR"] = o.fixtureDir;
  process.env["RED_FIRST_FAKE_MODEL"] = "1";
  process.env["TIRION_TIMEOUT_SEC"] = "60";
  process.env["GATE_TIMEOUT_MIN"] = "45";
  process.env["SHIFT_HOURS"] = "6";
}

export function appendNote(o: Offline, name: string, value: unknown): void {
  appendFileSync(join(o.fixtureDir, name), JSON.stringify(value) + "\n");
}
